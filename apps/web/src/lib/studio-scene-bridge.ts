import type { VideoCut, VideoResult, VideoSource } from './studio-video';
import type { Selection } from './studio-scene-media';
import type { Step } from './studio-demo';

export type TimelineItem = Selection & { occurrence: { source: string; key: string; start: number; end: number } };
export function timelineItems(source: VideoSource, cuts: VideoCut[], output?: VideoResult | null): TimelineItem[] {
  let position = 0;
  return cuts.map((c, i) => {
    const start = output ? position : c.start;
    position += c.end - c.start;
    const end = output ? (i === cuts.length - 1 ? output.duration : position) : c.end;
    return {
      asset: output?.video_url ?? source.media_url,
      start,
      end,
      name: source.name,
      title: c.title.slice(0, 140),
      occurrence: { source: source.id, key: c.key, start: c.start, end: c.end },
    };
  });
}

// Reuse an existing layout only when its entire source range is unchanged.
// Two uses of the same source interval can have completely different masks.
export function reconcileScenes(steps: Step[], items: TimelineItem[]) {
  const indexed = new Map(steps.filter((s) => s.occurrence).map((s) => [s.occurrence!.key, s]));
  return items.map((item) => {
    const before = indexed.get(item.occurrence.key),
      origin = before?.occurrence;
    if (
      !before?.clip ||
      !origin ||
      origin.source !== item.occurrence.source ||
      origin.start !== item.occurrence.start ||
      origin.end !== item.occurrence.end ||
      before.clip.asset !== item.asset ||
      before.clip.offset !== item.start ||
      Math.abs(before.seconds - ((item.end ?? 0) - item.start)) > 0.02
    )
      return null;
    return before;
  });
}
