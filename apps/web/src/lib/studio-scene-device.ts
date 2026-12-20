import * as T from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { Step } from './studio-demo';
import { drawMouse, type Gesture } from './studio-demo-mouse';

function release(root: T.Object3D) {
  root.traverse((child) => {
    if (!(child instanceof T.Mesh)) return;
    child.geometry.dispose();
    for (const material of [child.material].flat()) {
      for (const value of Object.values(material)) if (value instanceof T.Texture) value.dispose();
      material.dispose();
    }
  });
}

// Restrict imported props to small self-contained meshes. Neither a URL loader
// nor an unbounded embedded texture is needed to display a product prototype.
async function objectFrom(file: File) {
  const bad = () =>
    Error(
      'Choose a self-contained GLB under 12 MB with plain materials, no textures, compression, external links or extra files.'
    );
  if (file.size < 28 || file.size > 12 * 1024 ** 2) throw bad();
  const bytes = await file.arrayBuffer(),
    head = new DataView(bytes);
  if (
    head.getUint32(0, true) !== 0x46546c67 ||
    head.getUint32(4, true) !== 2 ||
    head.getUint32(8, true) !== file.size ||
    head.getUint32(16, true) !== 0x4e4f534a ||
    head.getUint32(12, true) > 1024 * 1024
  )
    throw bad();
  const raw = new TextDecoder().decode(new Uint8Array(bytes, 20, head.getUint32(12, true)));
  const model = JSON.parse(raw, (key, value) => {
    if (
      ['uri', 'extensions', 'sparse', '__proto__', 'constructor', 'prototype', 'targets', 'skins'].includes(
        key
      )
    )
      throw bad();
    return value;
  });
  if (
    model.images?.length ||
    model.textures?.length ||
    model.extensionsRequired?.length ||
    model.buffers?.length !== 1 ||
    !model.meshes?.length ||
    model.meshes.length > 128 ||
    !model.nodes?.length ||
    model.nodes.length > 256 ||
    !model.accessors?.length ||
    model.accessors.length > 1024
  )
    throw bad();
  let vertices = 0;
  for (const a of model.accessors) {
    if (
      !Number.isSafeInteger(a.count) ||
      a.count < 1 ||
      a.bufferView === undefined ||
      (vertices += a.count) > 800000
    )
      throw bad();
  }
  const visited = new Set<number>();
  function walk(i: number, depth: number) {
    if (visited.has(i) || !model.nodes[i] || depth > 40) throw bad();
    visited.add(i);
    for (const child of model.nodes[i].children ?? []) walk(child, depth + 1);
  }
  if (model.scenes?.length !== 1) throw bad();
  for (const i of model.scenes[0].nodes ?? []) walk(i, 0);
  const manager = new T.LoadingManager();
  manager.setURLModifier(() => {
    throw bad();
  });
  const asset = await new GLTFLoader(manager).parseAsync(bytes, '');
  const bounds = new T.Box3().setFromObject(asset.scene),
    size = bounds.getSize(new T.Vector3());
  const ratio = 3.45 / Math.max(size.x, size.y, size.z);
  if (!Number.isFinite(ratio) || ratio <= 0) {
    release(asset.scene);
    throw bad();
  }
  asset.scene.scale.multiplyScalar(ratio);
  asset.scene.position.copy(bounds.getCenter(new T.Vector3())).multiplyScalar(-ratio);
  return { asset: asset.scene, animation: asset.animations[0] };
}

export class DeviceStage {
  private renderer = new T.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  private camera = new T.PerspectiveCamera(38, 1, 0.1, 60);
  private scene = new T.Scene();
  private screen = document.createElement('canvas');
  private texture = new T.CanvasTexture(this.screen);
  private lamp = new T.DirectionalLight('#fff', 2.2);
  private rigs = new Map<string | File, { group: T.Group; mixer?: T.AnimationMixer }>();
  constructor() {
    this.screen.width = 1280;
    this.screen.height = 720;
    this.texture.colorSpace = T.SRGBColorSpace;
    this.camera.position.z = 8;
    this.lamp.position.set(-2, 4, 6);
    const fill = new T.DirectionalLight('#c6e7ff', 2.7);
    fill.position.set(3, 2, -4);
    this.scene.add(new T.HemisphereLight('#ffffff', '#b6c6dc', 1.9), this.lamp, fill);
  }
  async prepare(step: Step) {
    const key = step.motion === 'object' ? step.model : step.motion;
    if (!key || this.rigs.has(key)) return;
    const group = new T.Group();
    let mixer: T.AnimationMixer | undefined;
    if (key instanceof File) {
      const object = await objectFrom(key);
      group.add(object.asset);
      if (object.animation) {
        mixer = new T.AnimationMixer(object.asset);
        mixer.clipAction(object.animation).play();
      }
    } else {
      const laptop = key === 'laptop',
        width = laptop ? 5.55 : key === 'tablet' ? 3.45 : 2.05;
      const height = laptop ? 3.13 : 4.05;
      const slab = (w: number, h: number, d: number, y: number, z: number, color: string) => {
        const mesh = new T.Mesh(
          new T.BoxGeometry(w, h, d),
          new T.MeshStandardMaterial({ color, roughness: 0.32, metalness: 0.48 })
        );
        mesh.position.set(0, y, z);
        group.add(mesh);
      };
      slab(width + 0.22, height + 0.22, 0.17, 0, 0, '#77828a');
      slab(width + 0.15, height + 0.15, 0.02, 0, 0.089, '#181d26');
      const display = new T.Mesh(
        new T.PlaneGeometry(width, height),
        new T.MeshBasicMaterial({ map: this.texture })
      );
      display.position.z = 0.107;
      group.add(display);
      if (laptop) {
        slab(width + 0.38, 0.11, 1.95, -height / 2 - 0.1, 0.88, '#b1b9bd');
        slab(width - 0.45, 0.01, 0.82, -height / 2 - 0.038, 0.61, '#454b52');
        slab(1.4, 0.01, 0.66, -height / 2 - 0.038, 1.44, '#929a9e');
      }
    }
    this.rigs.set(key, { group, mixer });
    this.scene.add(group);
  }
  draw(
    step: Step,
    picture: HTMLCanvasElement,
    phase: number,
    time: number,
    w: number,
    h: number,
    gesture?: Gesture
  ) {
    const key = step.motion === 'object' ? step.model : step.motion;
    const rig = key && this.rigs.get(key);
    if (!rig) throw Error('The 3D object is not ready.');
    if (this.renderer.getContext().isContextLost())
      throw Error('Graphics memory is unavailable. Try again or choose a flat layout.');
    for (const item of this.rigs.values()) item.group.visible = item === rig;
    const ratio = step.motion === 'phone' ? 2.05 / 4.05 : step.motion === 'tablet' ? 3.45 / 4.05 : 16 / 9;
    const width = Math.round(720 * ratio);
    if (this.screen.width !== width) this.screen.width = width;
    const c = this.screen.getContext('2d')!,
      scale = Math.min(width / picture.width, 720 / picture.height);
    c.fillStyle = '#161e25';
    c.fillRect(0, 0, width, 720);
    c.drawImage(
      picture,
      (width - picture.width * scale) / 2,
      (720 - picture.height * scale) / 2,
      picture.width * scale,
      picture.height * scale
    );
    if (gesture) {
      const area = {
        x: (width - picture.width * scale) / 2,
        y: (720 - picture.height * scale) / 2,
        w: picture.width * scale,
        h: picture.height * scale,
      };
      c.save();
      c.beginPath();
      c.rect(area.x, area.y, area.w, area.h);
      c.clip();
      drawMouse(c, gesture, area);
      c.restore();
    }
    this.texture.needsUpdate = true;
    const targetW = Math.min(1800, Math.max(64, Math.round(w))),
      targetH = Math.min(1700, Math.max(64, Math.round(h)));
    if (this.renderer.domElement.width !== targetW || this.renderer.domElement.height !== targetH)
      this.renderer.setSize(targetW, targetH, false);
    this.camera.aspect = w / h;
    this.camera.position.z = Math.max(
      7.2,
      (step.motion === 'laptop' ? 9.6 : step.motion === 'phone' ? 5.1 : 7.8) / this.camera.aspect
    );
    this.camera.updateProjectionMatrix();
    this.lamp.color.set(step.light === 'warm' ? '#ffd4a4' : step.light === 'studio' ? '#bfceff' : '#ffffff');
    rig.group.rotation.set(
      0.1,
      (step.direction ?? 1) *
        (step.amount ?? 0.7) *
        (1 - phase) *
        (step.motion === 'object' ? Math.PI * 2 : 0.85),
      0
    );
    rig.mixer?.setTime(time);
    this.renderer.render(this.scene, this.camera);
    return this.renderer.domElement;
  }
  dispose() {
    release(this.scene);
    this.texture.dispose();
    this.rigs.clear();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
  }
}
