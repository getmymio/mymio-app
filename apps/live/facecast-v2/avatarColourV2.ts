export type AvatarColourFilterV2 = 'original' | 'warm' | 'cool' | 'monochrome' | 'soft-pastel' | 'vivid' | 'sepia' | 'noir';

export type AvatarColourV2 = {
  filter: AvatarColourFilterV2;
  brightness: number;
  hue: number;
  contrast: number;
  gamma: number;
  shadows: number;
  saturation: number;
};

export const defaultAvatarColourV2: Readonly<AvatarColourV2> = Object.freeze({
  filter: 'original', brightness: 0, hue: 0, contrast: 0, gamma: 100, shadows: 0, saturation: 0,
});

type RGB = [number, number, number];
type Channel = [...RGB, number];
type ColourMatrix = [Channel, Channel, Channel];
type Grade = { matrix: ColourMatrix; exponent: number; shadows: number; gammaCurve?: Float32Array };

const luma: RGB = [0.213, 0.715, 0.072];
const shadowRange = 0.72;
const gammaCurveSteps = 4096;
const svgNamespace = 'http://www.w3.org/2000/svg';

function tone(saturation: number, gain: RGB = [1, 1, 1], bias: RGB = [0, 0, 0]): ColourMatrix {
  function channel(index: number): Channel {
    const [red, green, blue] = luma.map((weight, source) => gain[index] * (
      weight * (1 - saturation) + (source === index ? saturation : 0)
    ));
    return [red, green, blue, bias[index]];
  }
  return [channel(0), channel(1), channel(2)];
}

const presets: Record<AvatarColourFilterV2, ColourMatrix> = {
  original: tone(1),
  warm: tone(1.07, [1.05, 1.01, 0.88], [0.038, 0.008, -0.018]),
  cool: tone(1.04, [0.90, 1.01, 1.08], [-0.024, 0.008, 0.038]),
  monochrome: tone(0),
  'soft-pastel': tone(0.68, [0.85, 0.84, 0.84], [0.105, 0.09, 0.114]),
  vivid: tone(1.38, [1.12, 1.12, 1.12], [-0.06, -0.06, -0.06]),
  sepia: [[0.393, 0.769, 0.189, 0], [0.349, 0.686, 0.168, 0], [0.272, 0.534, 0.131, 0]],
  noir: tone(0, [1.35, 1.35, 1.35], [-0.17, -0.17, -0.17]),
};

function compose(left: ColourMatrix, right: ColourMatrix): ColourMatrix {
  function channel([r, g, b, bias]: Channel): Channel {
    const combine = (index: number) => r * right[0][index] + g * right[1][index] + b * right[2][index];
    return [combine(0), combine(1), combine(2), combine(3) + bias];
  }
  return [channel(left[0]), channel(left[1]), channel(left[2])];
}

function hueRotation(degrees: number): ColourMatrix {
  const angle = degrees * Math.PI / 180;
  const cosine = Math.cos(angle);
  const sine = Math.sin(angle);
  const [r, g, b] = luma;
  return [
    [r + (1 - r) * cosine - r * sine, g - g * cosine - g * sine, b - b * cosine + (1 - b) * sine, 0],
    [r - r * cosine + 0.143 * sine, g + (1 - g) * cosine + 0.14 * sine, b - b * cosine - 0.283 * sine, 0],
    [r - r * cosine - (1 - r) * sine, g - g * cosine + g * sine, b + (1 - b) * cosine + b * sine, 0],
  ];
}

function makeGrade(colour: AvatarColourV2): Grade {
  const contrast = 1 + colour.contrast * 0.009;
  const offset = (1 - contrast) / 2 + colour.brightness * 0.0035;
  const adjustments = tone(1 + colour.saturation / 100, [contrast, contrast, contrast], [offset, offset, offset]);
  const manual = compose(adjustments, hueRotation(colour.hue));
  return {
    matrix: compose(manual, presets[colour.filter]),
    exponent: 100 / colour.gamma,
    shadows: colour.shadows * 0.0045,
  };
}

function key(colour: AvatarColourV2): string {
  const {filter, brightness, hue, contrast, gamma, shadows, saturation} = colour;
  return `${filter}/${brightness}/${hue}/${contrast}/${gamma}/${shadows}/${saturation}`;
}

const neutralKey = key(defaultAvatarColourV2);

type Surface = {
  brush: CanvasRenderingContext2D;
  filter: SVGFilterElement | null;
  gradeKey: string;
  grade: Grade | null;
};

type DocumentSurfaces = {
  usesSvg: boolean;
  stage?: Surface;
  preview?: Surface;
};

const documents = new WeakMap<Document, DocumentSurfaces>();
let nextFilter = 0;

function makeSvgFilter(doc: Document): SVGFilterElement {
  const svg = doc.createElementNS(svgNamespace, 'svg');
  svg.setAttribute('width', '0');
  svg.setAttribute('height', '0');
  svg.setAttribute('aria-hidden', 'true');
  svg.style.position = 'absolute';
  svg.style.pointerEvents = 'none';
  const filter = doc.createElementNS(svgNamespace, 'filter');
  filter.id = `facecast-v2-grade-${++nextFilter}`;
  for (const [property, value] of Object.entries({ x: '0%', y: '0%', width: '100%', height: '100%', 'color-interpolation-filters': 'sRGB' })) {
    filter.setAttribute(property, value);
  }
  svg.append(filter);
  (doc.body ?? doc.documentElement).append(svg);
  return filter;
}

function configureSvgGrade(filter: SVGFilterElement, grade: Grade) {
  const doc = filter.ownerDocument;
  const graph: SVGElement[] = [];
  function primitive(name: string, attributes: Record<string, string | number>) {
    const node = doc.createElementNS(svgNamespace, name);
    for (const [property, value] of Object.entries(attributes)) node.setAttribute(property, String(value));
    graph.push(node);
    return node;
  }
  function curve(input: string, result: string, exponent: number, amplitude = 1, offset = 0) {
    const transfer = primitive('feComponentTransfer', { in: input, result });
    for (const channel of ['R', 'G', 'B']) {
      const fn = doc.createElementNS(svgNamespace, `feFunc${channel}`);
      for (const [property, value] of Object.entries({ type: 'gamma', exponent, amplitude, offset })) {
        fn.setAttribute(property, String(value));
      }
      transfer.append(fn);
    }
  }

  const hasShadows = grade.shadows !== 0;
  // The shadow blend operates on opaque RGB. Restore the original alpha once,
  // after blending, so antialiased and transparent pixels keep their coverage.
  const alphaRow = hasShadows ? '0 0 0 0 1' : '0 0 0 1 0';
  const rows = grade.matrix.map(([r, g, b, bias]) => `${r} ${g} ${b} 0 ${bias}`);
  primitive('feColorMatrix', { in: 'SourceGraphic', type: 'matrix', values: [...rows, alphaRow].join(' '), result: 'grade' });
  if (grade.exponent !== 1) curve('grade', 'gamma', grade.exponent);
  if (hasShadows) {
    const input = grade.exponent === 1 ? 'grade' : 'gamma';
    const inverseLuma = `${luma.map(value => -value / shadowRange).join(' ')} 0 1`;
    primitive('feColorMatrix', { in: input, type: 'matrix', values: `${inverseLuma} ${inverseLuma} ${inverseLuma} ${alphaRow}`, result: 'low' });
    const lifted = grade.shadows > 0;
    curve('low', 'shadows', 2, grade.shadows, lifted ? 0 : 1);
    primitive('feBlend', { in: input, in2: 'shadows', mode: lifted ? 'screen' : 'multiply', result: 'shadowGrade' });
    primitive('feComposite', { in: 'shadowGrade', in2: 'SourceAlpha', operator: 'in' });
  }

  filter.replaceChildren(...graph);
}

function unit(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function sampleCurve(curve: Float32Array, value: number): number {
  const position = value * gammaCurveSteps;
  const index = Math.floor(position);
  const from = curve[index];
  return index === gammaCurveSteps ? from : from + (curve[index + 1] - from) * (position - index);
}

function applyPixels(pixels: Uint8ClampedArray, grade: Grade) {
  const { matrix: [red, green, blue], exponent, shadows } = grade;
  if (exponent !== 1 && !grade.gammaCurve) {
    grade.gammaCurve = Float32Array.from({length: gammaCurveSteps + 1}, (_, index) => (index / gammaCurveSteps) ** exponent);
  }
  const curve = grade.gammaCurve;
  for (let index = 0; index < pixels.length; index += 4) {
    if (!pixels[index + 3]) continue;
    const r = pixels[index] / 255;
    const g = pixels[index + 1] / 255;
    const b = pixels[index + 2] / 255;
    let rr = unit(red[0] * r + red[1] * g + red[2] * b + red[3]);
    let gg = unit(green[0] * r + green[1] * g + green[2] * b + green[3]);
    let bb = unit(blue[0] * r + blue[1] * g + blue[2] * b + blue[3]);
    if (curve) {
      rr = sampleCurve(curve, rr);
      gg = sampleCurve(curve, gg);
      bb = sampleCurve(curve, bb);
    }
    if (shadows !== 0) {
      const luminance = rr * luma[0] + gg * luma[1] + bb * luma[2];
      const weight = Math.max(0, 1 - luminance / shadowRange);
      const amount = shadows * weight * weight;
      if (shadows > 0) {
        rr += (1 - rr) * amount;
        gg += (1 - gg) * amount;
        bb += (1 - bb) * amount;
      } else {
        rr *= 1 + amount;
        gg *= 1 + amount;
        bb *= 1 + amount;
      }
    }
    pixels[index] = rr * 255;
    pixels[index + 1] = gg * 255;
    pixels[index + 2] = bb * 255;
  }
}

function svgGradeWorks(doc: Document): boolean {
  const input = doc.createElement('canvas');
  input.width = 2;
  input.height = 1;
  const source = input.getContext('2d');
  const output = doc.createElement('canvas');
  output.width = 2;
  output.height = 1;
  const target = output.getContext('2d');
  if (!source || !target || !('filter' in target)) return false;

  const filter = makeSvgFilter(doc);
  try {
    const grade = makeGrade({ ...defaultAvatarColourV2, gamma: 167, shadows: 52 });
    source.fillStyle = '#18181880';
    source.fillRect(0, 0, 1, 1);
    const expected = source.getImageData(0, 0, 2, 1).data;
    applyPixels(expected, grade);
    configureSvgGrade(filter, grade);
    target.filter = `url(#${filter.id})`;
    target.drawImage(input, 0, 0);
    const actual = target.getImageData(0, 0, 2, 1).data;
    return actual[3] === expected[3] && actual[7] === 0 && Math.abs(actual[0] - expected[0]) <= 6;
  } catch {
    return false;
  } finally {
    filter.parentElement?.remove();
  }
}

function scratch(brush: CanvasRenderingContext2D, surfaceName: string): Surface | null {
  const { ownerDocument: doc, width, height } = brush.canvas;
  if (width === 0 || height === 0) return null;
  let surfaces = documents.get(doc);
  if (!surfaces) {
    surfaces = { usesSvg: svgGradeWorks(doc) };
    documents.set(doc, surfaces);
  }

  const category = surfaceName === 'stage' ? 'stage' : 'preview';
  let surface = surfaces[category];
  if (!surface) {
    const canvas = doc.createElement('canvas');
    const context = canvas.getContext('2d', surfaces.usesSvg ? undefined : { willReadFrequently: true });
    if (!context) return null;
    surface = { brush: context, filter: surfaces.usesSvg ? makeSvgFilter(doc) : null, gradeKey: '', grade: null };
    surfaces[category] = surface;
  }
  if (surface.brush.canvas.width !== width) surface.brush.canvas.width = width;
  if (surface.brush.canvas.height !== height) surface.brush.canvas.height = height;
  return surface;
}

export function renderAvatarColourV2(
  brush: CanvasRenderingContext2D,
  colour: AvatarColourV2 | null | undefined,
  paint: (target: CanvasRenderingContext2D) => void,
  surfaceName = 'stage',
): void {
  const gradeKey = colour ? key(colour) : neutralKey;
  if (!colour || gradeKey === neutralKey) {
    paint(brush);
    return;
  }
  const surface = scratch(brush, surfaceName);
  if (!surface) {
    paint(brush);
    return;
  }

  const { brush: drawing, filter } = surface;
  const { width, height } = drawing.canvas;
  if (surface.gradeKey !== gradeKey || !surface.grade) {
    surface.gradeKey = gradeKey;
    surface.grade = makeGrade(colour);
    if (filter) configureSvgGrade(filter, surface.grade);
  }
  drawing.clearRect(0, 0, width, height);
  drawing.save();
  try {
    paint(drawing);
  } finally {
    drawing.restore();
  }

  if (!filter) {
    const frame = drawing.getImageData(0, 0, width, height);
    applyPixels(frame.data, surface.grade);
    drawing.putImageData(frame, 0, 0);
  }

  brush.save();
  try {
    brush.imageSmoothingEnabled = false;
    if (filter) brush.filter = `url(#${filter.id})`;
    brush.drawImage(drawing.canvas, 0, 0);
  } finally {
    brush.restore();
  }
}
