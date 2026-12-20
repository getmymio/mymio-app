import { sceneAt, type Demo, type Scene } from './studio-demo';
import { paintDemo } from './studio-demo-paint';
import type { Frames } from './studio-scene-media';
import type { DeviceStage } from './studio-scene-device';
import { createPresenterMatte } from './studio-scene-track';

// Preview and export have distinct resource lifetimes. Process at most one
// preview frame at a time, coalescing requests while a mask is being computed.
export class SceneRuntime {
  private stage?: DeviceStage;
  private matte?: ReturnType<typeof createPresenterMatte>;
  private closed = false;
  dispose() {
    this.closed = true;
    this.matte?.close();
    this.stage?.dispose();
  }
  async paint(
    c: CanvasRenderingContext2D,
    demo: Demo,
    list: Scene[],
    frames: Frames,
    t: number,
    edit: boolean,
    signal?: AbortSignal
  ) {
    const current = sceneAt(list, t);
    if (!current) return;
    const previous = list[list.indexOf(current) - 1];
    for (const scene of [previous, current]) {
      if (!scene || scene.kind !== 'step' || (scene !== current && (edit || t - current.start > 1.21))) continue;
      const step = demo.steps[scene.index];
      if (!edit && ['phone', 'laptop', 'tablet', 'object'].includes(step.motion ?? '')) {
        if (!this.stage) {
          const { DeviceStage } = await import('./studio-scene-device');
          if (this.closed) return;
          try {
            this.stage = new DeviceStage();
          } catch {
            throw Error('3D needs graphics acceleration. Choose a flat movement to continue.');
          }
        }
        if (step.motion === 'object' && !step.model)
          throw Error('Add a GLB object in Scenes, or choose another movement.');
        await this.stage.prepare(step);
        if (this.closed) return;
      }
      if (!edit && step.inset && step.cutout && step.layout === 'pip') {
        const img = frames.get(step.inset.image);
        if (!img) throw Error('Missing presenter. Choose a second view.');
        this.matte ??= createPresenterMatte();
        const cutout = await this.matte.cutout(img, img.width, img.height, signal);
        if (this.closed) return;
        const copy = document.createElement('canvas');
        copy.width = cutout.width;
        copy.height = cutout.height;
        copy.getContext('2d')!.drawImage(cutout, 0, 0);
        frames.set(step.inset.image, copy);
      }
    }
    signal?.throwIfAborted();
    if (!this.closed) return paintDemo(c, demo, list, frames, t, edit, this.stage);
  }
}
