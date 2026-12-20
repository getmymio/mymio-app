import { demoChapterTimes, demoScript, scenesFor, type Demo } from './studio-demo';
import { readScreenshot } from './studio-demo-input';

export function demoVtt(demo: Demo) {
  const stamp = (seconds: number) => new Date(Math.round(seconds * 1000)).toISOString().slice(11, 23);
  const lines = demoScript(demo);
  const cues = scenesFor(demo).flatMap((s, i) => {
    const text = lines[i]
      .trim()
      .replace(/\s+/g, ' ')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    return text ? [stamp(s.start) + ' --> ' + stamp(s.end) + '\n' + text] : [];
  });
  return cues.length ? 'WEBVTT\n\n' + cues.join('\n\n') + '\n' : '';
}

// Use only the creator's visible copy. Filenames, OCR and transcript notes may contain private details.
export function releaseNotes(demo: Demo) {
  const steps = demo.steps.map((s) => s.title.trim()).filter(Boolean);
  const questions = steps.flatMap((line, i) => {
    const answer = steps[i + 1];
    return line.endsWith('?') && answer && !answer.endsWith('?') ? [line + '\n' + answer] : [];
  });
  const intro = demo.intro && demo.title.trim();
  const overview = [
    intro && demo.title,
    intro && demo.subtitle,
    steps[0],
    steps.length > 1 && steps.at(-1),
    demo.outro && demo.closing,
  ].filter(Boolean);
  const labels = demoChapterTimes(demo);
  return [
    Array.from(new Set(overview)).join('\n'),
    labels.join('\n'),
    questions.length && 'Q&A\n' + questions.join('\n\n'),
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function demoStyle({ product, logo, theme, accent, font, progress, transition }: Demo) {
  return { product, logo, theme, accent, font, progress, transition };
}
const maxStyleSize = 9 * 1024 * 1024;
export async function encodeStyle(demo: Demo) {
  const { logo, ...fields } = demoStyle(demo);
  let image: string | undefined;
  if (logo) {
    if (logo.size > 6 * 1024 * 1024) throw Error('Choose a smaller logo to share this style.');
    image = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(Error('Could not open the logo. Choose a new image and try again.'));
      reader.readAsDataURL(logo);
    });
  }
  return new Blob([JSON.stringify({ format: 'yap-style-1', ...fields, image })], {
    type: 'application/json',
  });
}
export async function decodeStyle(file: Blob): Promise<ReturnType<typeof demoStyle>> {
  const invalid = Error('Choose a style file exported from Product demo → Design.');
  if (file.size > maxStyleSize) throw invalid;
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    throw invalid;
  }
  if (
    !data ||
    data.format !== 'yap-style-1' ||
    typeof data.product !== 'string' ||
    data.product.length > 40 ||
    !['ink', 'paper', 'forest'].includes(data.theme) ||
    !['slide', 'fade', 'cut', 'dissolve', 'push', 'iris', 'split', 'zoom', 'curtain', 'dip'].includes(
      data.transition
    ) ||
    (data.font !== undefined && !['system', 'serif', 'mono'].includes(data.font)) ||
    (data.accent !== undefined && (typeof data.accent !== 'string' || !/^#[\da-f]{6}$/i.test(data.accent))) ||
    (data.progress !== undefined && typeof data.progress !== 'boolean')
  )
    throw invalid;
  let logo: Blob | undefined;
  if (data.image !== undefined) {
    if (
      typeof data.image !== 'string' ||
      !/^data:image\/(png|webp|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/.test(data.image)
    )
      throw invalid;
    let bytes;
    try {
      bytes = Uint8Array.from(atob(data.image.split(',')[1]), (c) => c.charCodeAt(0));
    } catch {
      throw invalid;
    }
    logo = (await readScreenshot(new File([bytes], 'logo'))).image;
  }
  return { ...demoStyle(data), logo };
}
