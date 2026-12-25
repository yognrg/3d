import * as THREE from 'three';

const GROUND = '#f6b51e'; // keep in step with --ground in style.css
const SIDE = '#d3125f';
const SIDE_DEEP = '#6d0a3c';

const REACH = 4.6; // radius of the bump under the pointer
const LIFT = 5.2; // its height
const MEMORY = 1.5; // seconds for a trail to fade to about a third
const IDLE_AFTER = 5; // seconds without input before the field plays by itself
const WAVE_SPEED = 24;
const WAVE_LIFE = 3.2;
const PIN_LENGTH = 12;
const ROW = Math.sqrt(3) / 2; // row spacing of a hex grid

type Wave = { x: number; z: number; age: number };

function pinGeometry() {
  const r = 0.455;
  const profile: [number, number, string][] = [
    [r, -PIN_LENGTH, SIDE_DEEP],
    [r, -4.5, SIDE],
    [r, -0.12, SIDE],
    // Doubled ring, so side and cap colours meet on a hard edge
    [r, -0.12, GROUND],
    [r - 0.035, -0.035, GROUND],
    [r - 0.12, 0, GROUND],
    [0, 0, GROUND],
  ];
  const segments = 14;
  const geometry = new THREE.LatheGeometry(
    profile.map(([x, y]) => new THREE.Vector2(x, y)),
    segments,
  );
  // The lathe's last column misses its first by a rounding error, which shows
  // as pinholes along the seam. Snap them together.
  const position = geometry.getAttribute('position');
  for (let j = 0; j < profile.length; j++) {
    position.setXYZ(segments * profile.length + j, 0, profile[j][1], profile[j][0]);
    position.setXYZ(j, 0, profile[j][1], profile[j][0]);
  }
  // Turned a little so no facet edge lies exactly along a pixel column, which
  // also lets hairlines through.
  geometry.rotateY(0.17);
  const colors: number[] = [];
  const color = new THREE.Color();
  for (let s = 0; s <= segments; s++) {
    for (const [, , hex] of profile) colors.push(...color.set(hex).toArray());
  }
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  return geometry;
}

export class PinField {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(32, 1, 1, 200);
  private pins: THREE.InstancedMesh;

  private count: number;
  private px: Float32Array;
  private pz: Float32Array;
  private height: Float32Array;
  private speed: Float32Array;
  private trail: Float32Array;

  private waves: Wave[] = [];
  private ray = new THREE.Raycaster();
  private plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -1.5);
  private ndc = new THREE.Vector2();
  private hit = new THREE.Vector3();

  private pointerInside = false;
  private lastInput = -Infinity;
  private brush: { x: number; z: number } | null = null; // brush position last frame
  private sway = new THREE.Vector2();
  private eye = new THREE.Vector3();

  private time = 0;
  private last = 0;
  private frameCost = 16;
  private pixelRatio = Math.min(devicePixelRatio, 2);
  private calm = matchMedia('(prefers-reduced-motion: reduce)');

  constructor(canvas: HTMLCanvasElement, private hero: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.renderer.shadowMap.enabled = true;
    this.scene.background = new THREE.Color(GROUND);
    this.scene.fog = new THREE.Fog(GROUND, 40, 61);

    const small = Math.min(innerWidth, screen.width) < 700;
    const cols = small ? 60 : 124;
    const rows = small ? 78 : 80;
    this.count = cols * rows;
    this.px = new Float32Array(this.count);
    this.pz = new Float32Array(this.count);
    this.height = new Float32Array(this.count);
    this.speed = new Float32Array(this.count);
    this.trail = new Float32Array(this.count);

    this.pins = new THREE.InstancedMesh(
      pinGeometry(),
      new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5 }),
      this.count,
    );
    this.pins.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.pins.castShadow = this.pins.receiveShadow = true;
    this.pins.frustumCulled = false;
    const matrix = new THREE.Matrix4();
    for (let i = 0; i < this.count; i++) {
      const row = Math.floor(i / cols);
      this.px[i] = (i % cols) - cols / 2 + (row % 2) * 0.5;
      this.pz[i] = 20 - row * ROW;
      this.pins.setMatrixAt(i, matrix.makeTranslation(this.px[i], 0, this.pz[i]));
    }
    this.scene.add(this.pins);

    const sun = new THREE.DirectionalLight('#fbfbe6', 2.4);
    sun.position.set(-26, 30, 4);
    sun.target.position.set(0, 0, -8);
    sun.castShadow = true;
    sun.shadow.mapSize.setScalar(small ? 1024 : 2048);
    sun.shadow.radius = 3;
    sun.shadow.normalBias = 0.06;
    const box = sun.shadow.camera;
    box.left = -44; box.right = 44; box.top = 44; box.bottom = -30;
    box.near = 1; box.far = 110;
    this.scene.add(sun, sun.target, new THREE.HemisphereLight('#ffdccb', '#ff8fb0', 1.9));

    hero.addEventListener('pointermove', this.onPointer);
    hero.addEventListener('pointerdown', this.onPointer);
    hero.addEventListener('pointerleave', () => (this.pointerInside = false));
    hero.addEventListener('pointercancel', () => (this.pointerInside = false));
    hero.addEventListener('click', (event) => {
      if ((event.target as Element).closest('a, button')) return;
      this.aim(event);
      const point = this.pointOnField();
      if (point) this.wave(point.x, point.z);
    });

    new ResizeObserver(() => this.resize()).observe(hero);
    this.resize();

    // Run the first seconds up front, so the opening frame already has a shape
    this.placeCamera(0);
    for (let i = 0; i < 60; i++) {
      this.time += 1 / 30;
      this.simulate(1 / 30);
    }

    // Only draw while the hero is on screen
    new IntersectionObserver(([entry]) => {
      this.last = 0;
      this.renderer.setAnimationLoop(entry.isIntersecting ? this.frame : null);
    }).observe(hero);
  }

  /** Send a ripple out from a point on the field. */
  wave(x = 0, z = 4) {
    this.waves.push({ x, z, age: 0 });
    if (this.waves.length > 5) this.waves.shift();
    this.lastInput = this.time;
  }

  private onPointer = (event: PointerEvent) => {
    this.pointerInside = !(event.target as Element).closest('a, button');
    this.aim(event);
    this.lastInput = this.time;
  };

  private aim(event: MouseEvent) {
    const rect = this.hero.getBoundingClientRect();
    this.ndc.set(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      1 - ((event.clientY - rect.top) / rect.height) * 2,
    );
  }

  private pointOnField() {
    this.ray.setFromCamera(this.ndc, this.camera);
    return this.ray.ray.intersectPlane(this.plane, this.hit);
  }

  private resize() {
    const { clientWidth: w, clientHeight: h } = this.hero;
    this.renderer.setPixelRatio(this.pixelRatio);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  /** Where the bump should be now: under the pointer, or wandering when idle. */
  private brushTarget() {
    const idle = this.time - this.lastInput > IDLE_AFTER;
    if (this.pointerInside && !idle) {
      const point = this.pointOnField();
      return point && { x: point.x, z: point.z };
    }
    if (!idle) return null;
    const t = this.calm.matches ? 0.9 : this.time * 0.62;
    const width = Math.min(15, 9 * this.camera.aspect);
    return { x: Math.sin(t) * width, z: 2 + Math.sin(t * 2) * 6 };
  }

  private simulate(dt: number) {
    const calm = this.calm.matches;
    const target = this.brushTarget();
    // Sweep from last frame's position, so fast strokes leave no gaps.
    // A long jump (idle to pointer, re-entry) starts a new stroke instead.
    let from = this.brush ?? target;
    if (from && target && Math.hypot(target.x - from.x, target.z - from.z) > 25) from = target;
    this.brush = target;
    const dx = target && from ? target.x - from.x : 0;
    const dz = target && from ? target.z - from.z : 0;
    const len2 = dx * dx + dz * dz || 1;

    for (const wave of this.waves) wave.age += dt;
    this.waves = this.waves.filter((wave) => wave.age < WAVE_LIFE);

    const fade = Math.exp(-dt / MEMORY);
    const matrices = this.pins.instanceMatrix.array;
    for (let i = 0; i < this.count; i++) {
      const x = this.px[i];
      const z = this.pz[i];

      let trail = this.trail[i] * fade;
      if (target && from) {
        const along = Math.min(1, Math.max(0, ((x - from.x) * dx + (z - from.z) * dz) / len2));
        const ax = x - from.x - dx * along;
        const az = z - from.z - dz * along;
        const d2 = (ax * ax + az * az) / (REACH * REACH);
        // Hemisphere shoulder with a soft foot
        if (d2 < 4) trail = Math.max(trail, LIFT * Math.exp(-d2 * d2 * 1.6 - d2 * 0.5));
      }
      this.trail[i] = trail;

      let goal = trail;
      if (!calm) {
        goal += 0.28 * Math.sin(x * 0.16 + this.time * 0.8) * Math.sin(z * 0.2 - this.time * 0.55);
        for (const wave of this.waves) {
          const off = (Math.hypot(x - wave.x, z - wave.z) - wave.age * WAVE_SPEED) / 2.4;
          if (off > -3 && off < 3) goal += 3.4 * (1 - wave.age / WAVE_LIFE) * Math.exp(-off * off);
        }
      } else {
        // Reduced motion: a wave is a single soft swell that fades in place
        for (const wave of this.waves) {
          const d = Math.hypot(x - wave.x, z - wave.z) / 9;
          goal += 2.5 * Math.sin((wave.age / WAVE_LIFE) * Math.PI) * Math.exp(-d * d);
        }
      }

      // Spring towards the goal; slightly loose, critically damped when calm
      this.speed[i] += ((goal - this.height[i]) * 190 - this.speed[i] * (calm ? 28 : 17)) * dt;
      this.height[i] += this.speed[i] * dt;
      matrices[i * 16 + 13] = this.height[i];
    }
    this.pins.instanceMatrix.needsUpdate = true;
  }

  private placeCamera(dt: number) {
    const follow = 1 - Math.exp(-dt * 2.5);
    const moving = this.pointerInside && !this.calm.matches;
    this.sway.x += ((moving ? this.ndc.x : 0) - this.sway.x) * follow;
    this.sway.y += ((moving ? this.ndc.y : 0) - this.sway.y) * follow;
    this.eye.set(this.sway.x * 3, 27 + this.sway.y * 1.6, 36);
    this.camera.position.copy(this.eye);
    this.camera.lookAt(0, 0, -10.5);
  }

  /** Trade resolution for smoothness on slower GPUs. */
  private adapt(ms: number) {
    if (ms > 250) return; // tab switch or stall, not a slow GPU
    this.frameCost += (ms - this.frameCost) * 0.04;
    if (this.frameCost > 26 && this.pixelRatio > 0.8) {
      this.pixelRatio = Math.max(0.8, this.pixelRatio * 0.8);
      this.frameCost = 16;
      this.resize();
    }
  }

  private frame = (now: number) => {
    const ms = this.last ? now - this.last : 16;
    this.last = now;
    this.adapt(ms);
    const dt = Math.min(ms / 1000, 1 / 30);
    this.time += dt;
    this.placeCamera(dt);
    this.simulate(dt);
    this.renderer.render(this.scene, this.camera);
  };
}
