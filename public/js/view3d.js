// Three.js view of the mapped tree: glowing points in their real positions, orbit controls,
// status tinting, pixel picking, drag-to-correct and a marker for where the viewer stands.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const STATUS_COLORS = { tri: [0.25, 0.9, 0.5], single: [1, 0.85, 0.2], interp: [1, 0.5, 0.1], fixed: [1, 0.2, 0.9], manual: [0.3, 0.8, 1] };
export const STATUS_LABELS = { tri: 'seen from 2+ views', single: 'seen from 1 view', interp: 'interpolated', fixed: 'outlier, auto-fixed', manual: 'placed by hand' };

const VERT = `
  attribute vec3 color; attribute float size;
  varying vec3 vColor;
  uniform float uScale;
  uniform float uSolid;
  void main() {
    vColor = color;
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = size * uScale * mix(1.75, 1.0, uSolid) / -mv.z;
    gl_Position = projectionMatrix * mv;
  }`;
const FRAG = `
  varying vec3 vColor;
  uniform float uSolid;
  void main() {
    vec2 d = gl_PointCoord - 0.5;
    float r = length(d) * 2.0;
    if (r > 1.0) discard;
    float core = 1.0 - smoothstep(0.13, 0.24, r);
    float glow = 0.64 * exp(-3.4 * r) * (1.0 - smoothstep(0.75, 1.0, r));
    float a = mix(min(core + glow, 1.0), 1.0 - smoothstep(0.75, 1.0, r), uSolid);
    vec3 c = mix(sqrt(max(vColor, vec3(0.0))) + vColor * core * 0.42, vColor, uSolid);
    gl_FragColor = vec4(c, a);
  }`;

export class TreeView {
  constructor(container) {
    this.container = container;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    this.renderer.setClearColor(0x000000, 0);
    container.append(this.renderer.domElement);
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(42, 1, 0.02, 100);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.1;
    this.mode = 'colors'; // colors | status
    this.frameSource = null; // (dtSeconds) => Float32Array rgb 0..1, or null
    this.pixels = [];
    this.heightM = 1.8;
    this.viewerAngle = 0;
    this.selected = -1;
    this.editMode = false;
    this.showUncertain = false;
    this.gain = 1.6;
    this._last = performance.now();
    this._build();
    this._events();
    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
    this.renderer.setAnimationLoop(() => this._frame());
  }

  _build() {
    this.material = new THREE.ShaderMaterial({
      vertexShader: VERT, fragmentShader: FRAG, uniforms: { uScale: { value: 300 }, uSolid: { value: 0 } },
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    });
    this.points = new THREE.Points(new THREE.BufferGeometry(), this.material);
    this.points.frustumCulled = false;
    this.scene.add(this.points);

    this.chain = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0x2a3a4a, transparent: true, opacity: 0.8 }));
    this.chain.visible = false;
    this.scene.add(this.chain);

    this.rings = new THREE.Points(new THREE.BufferGeometry(), new THREE.PointsMaterial({ color: 0xff7a1a, size: 0.035, sizeAttenuation: true, transparent: true, opacity: 0.55, depthWrite: false }));
    this.scene.add(this.rings);

    this.sel = new THREE.Mesh(new THREE.RingGeometry(0.03, 0.04, 24), new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide, depthTest: false }));
    this.sel.visible = false;
    this.scene.add(this.sel);

    this.floor = new THREE.Group();
    this.scene.add(this.floor);
    this.viewer = new THREE.Group();
    const cone = new THREE.Mesh(new THREE.ConeGeometry(0.06, 0.16, 12), new THREE.MeshBasicMaterial({ color: 0x4da3ff }));
    cone.rotation.x = -Math.PI / 2; // points toward the tree (-z of the group)
    this.viewer.add(cone);
    this.scene.add(this.viewer);
  }

  resize() {
    const w = this.container.clientWidth || 1;
    const hgt = this.container.clientHeight || 1;
    this.renderer.setSize(w, hgt, false);
    this.renderer.domElement.style.width = '100%';
    this.renderer.domElement.style.height = '100%';
    this.camera.aspect = w / hgt;
    this.camera.updateProjectionMatrix();
    this.material.uniforms.uScale.value = hgt * this.renderer.getPixelRatio() * 2.0;
  }

  /** pixels: [{i,x,y,z,status,...}] in metres, y up. */
  setPixels(pixels, heightM) {
    const first = !this.pixels.length || this.pixels.length !== pixels.length;
    this.pixels = pixels;
    this.heightM = heightM || 1.8;
    const n = pixels.length;
    const pos = new Float32Array(n * 3);
    this.colors = new Float32Array(n * 3);
    const size = new Float32Array(n);
    this.maxR = 0.05;
    pixels.forEach((p, k) => { pos[k * 3] = p.x; pos[k * 3 + 1] = p.y; pos[k * 3 + 2] = p.z; this.maxR = Math.max(this.maxR, Math.hypot(p.x, p.z)); });
    const s = Math.max(0.02, Math.min(0.06, (this.heightM / Math.sqrt(Math.max(1, n))) * 0.55));
    size.fill(s);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(this.colors, 3));
    g.setAttribute('size', new THREE.BufferAttribute(size, 1));
    this.points.geometry.dispose();
    this.points.geometry = g;
    this.chain.geometry.dispose();
    this.chain.geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(pos.slice(), 3));
    const unc = [];
    pixels.forEach((p) => { if (p.status === 'interp' || p.status === 'fixed') unc.push(p.x, p.y, p.z); });
    this.rings.geometry.dispose();
    this.rings.geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array(unc), 3));
    this.rings.material.size = s * 1.9;
    this._floor();
    this.setViewerAngle(this.viewerAngle);
    if (first) this.resetCamera();
    this._statusColors();
  }

  _floor() {
    const materials = new Set();
    for (const item of this.floor.children) {
      item.geometry.dispose();
      materials.add(item.material);
    }
    for (const material of materials) material.dispose();
    this.floor.clear();
    const mat = new THREE.LineBasicMaterial({ color: 0x2b485e });
    for (const r of [this.maxR, this.maxR * 0.5]) {
      const pts = [];
      for (let a = 0; a <= 64; a++) pts.push(new THREE.Vector3(Math.sin((a / 64) * Math.PI * 2) * r, 0, Math.cos((a / 64) * Math.PI * 2) * r));
      this.floor.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), mat));
    }
    // tick at angle 0 (the side that faced the camera in view 1) and the trunk axis
    this.floor.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, this.maxR), new THREE.Vector3(0, 0, this.maxR * 1.25)]), new THREE.LineBasicMaterial({ color: 0x3ddc84 })));
    this.floor.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, this.heightM, 0)]), mat));
  }

  resetCamera() {
    const d = Math.max(this.heightM * 2.05, this.maxR * 5);
    const a = (this.viewerAngle * Math.PI) / 180;
    this.camera.position.set(Math.sin(a + 0.5) * d, this.heightM * 0.75, Math.cos(a + 0.5) * d);
    this.controls.target.set(0, this.heightM * 0.44, 0);
    this.controls.update();
  }

  /** Camera where the viewer stands, at eye height, looking at the tree. */
  viewFromViewer() {
    const a = (this.viewerAngle * Math.PI) / 180;
    const d = Math.max(this.heightM * 2.1, this.maxR * 5.5);
    this.camera.position.set(Math.sin(a) * d, Math.min(1.5, this.heightM * 0.8), Math.cos(a) * d);
    this.controls.target.set(0, this.heightM * 0.44, 0);
    this.controls.update();
  }

  viewFromTop() {
    this.camera.position.set(0.001, this.heightM * 3.2, 0.001);
    this.controls.target.set(0, this.heightM * 0.3, 0);
    this.controls.update();
  }

  setViewerAngle(deg) {
    this.viewerAngle = deg;
    const a = (deg * Math.PI) / 180;
    const d = this.maxR * 1.18 + 0.06;
    this.viewer.position.set(Math.sin(a) * d, 0.02, Math.cos(a) * d);
    this.viewer.rotation.y = a;
  }

  setMode(mode) {
    this.mode = mode;
    const solid = mode === 'status';
    this.material.uniforms.uSolid.value = solid ? 1 : 0;
    this.material.blending = solid ? THREE.NormalBlending : THREE.AdditiveBlending;
    this.material.needsUpdate = true;
    if (solid) this._statusColors();
  }

  _statusColors() {
    if (this.mode !== 'status' || !this.colors) return;
    this.pixels.forEach((p, k) => {
      const c = p.flag === 'outlier' ? STATUS_COLORS.fixed : STATUS_COLORS[p.status] || [0.5, 0.5, 0.5];
      this.colors.set(c, k * 3);
    });
    this.points.geometry.attributes.color.needsUpdate = true;
  }

  select(i) {
    this.selected = i;
    const p = this.pixels[i];
    this.sel.visible = !!p;
    if (p) this.sel.position.set(p.x, p.y, p.z);
  }

  _screen(p, v = new THREE.Vector3()) {
    v.set(p.x, p.y, p.z).project(this.camera);
    const r = this.renderer.domElement.getBoundingClientRect();
    return { x: (v.x * 0.5 + 0.5) * r.width, y: (-v.y * 0.5 + 0.5) * r.height, z: v.z };
  }

  pick(clientX, clientY, maxPx = 26) {
    const r = this.renderer.domElement.getBoundingClientRect();
    const x = clientX - r.left; const y = clientY - r.top;
    let best = -1; let bd = maxPx * maxPx; let bz = Infinity;
    const v = new THREE.Vector3();
    this.pixels.forEach((p, k) => {
      const s = this._screen(p, v);
      if (s.z > 1) return;
      const d = (s.x - x) ** 2 + (s.y - y) ** 2;
      if (d < bd - 36 || (d < bd + 36 && s.z < bz && d < maxPx * maxPx)) { bd = Math.min(bd, d); bz = s.z; best = k; }
    });
    return best;
  }

  _events() {
    const el = this.renderer.domElement;
    let down = null;
    let drag = null;
    el.addEventListener('pointerdown', (e) => {
      down = { x: e.clientX, y: e.clientY, t: performance.now() };
      if (this.editMode && this.selected >= 0) {
        const s = this._screen(this.pixels[this.selected]);
        const r = el.getBoundingClientRect();
        if (Math.hypot(s.x - (e.clientX - r.left), s.y - (e.clientY - r.top)) < 32) {
          drag = { z: s.z };
          this.controls.enabled = false;
          el.setPointerCapture(e.pointerId);
        }
      }
    });
    el.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const r = el.getBoundingClientRect();
      const v = new THREE.Vector3(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1, drag.z).unproject(this.camera);
      const p = this.pixels[this.selected];
      p.x = v.x; p.y = Math.max(0, Math.min(this.heightM, v.y)); p.z = v.z;
      const pos = this.points.geometry.attributes.position;
      pos.setXYZ(this.selected, p.x, p.y, p.z);
      pos.needsUpdate = true;
      this.sel.position.set(p.x, p.y, p.z);
      drag.moved = true;
    });
    el.addEventListener('pointerup', (e) => {
      if (drag) {
        this.controls.enabled = true;
        if (drag.moved) this.onDragEnd?.(this.selected, this.pixels[this.selected]);
        drag = null; down = null;
        return;
      }
      if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) < 8 && performance.now() - down.t < 500) {
        const i = this.pick(e.clientX, e.clientY);
        if (i >= 0) { this.select(i); this.onPick?.(i, this.pixels[i]); }
      }
      down = null;
    });
  }

  _frame() {
    const now = performance.now();
    const dt = Math.min(0.1, (now - this._last) / 1000);
    this._last = now;
    if (document.hidden || !this.container.offsetParent) return;
    this.controls.update(dt);
    if (this.sel.visible) this.sel.quaternion.copy(this.camera.quaternion);
    this.rings.visible = this.showUncertain && this.mode === 'colors';
    if (this.mode === 'colors' && this.colors && this.container.offsetParent !== null) {
      const src = this.frameSource ? this.frameSource(dt) : null;
      const c = this.colors;
      if (src && src.length >= c.length) {
        const g = this.gain;
        // a floor so dark pixels stay faintly visible as the tree's shape
        for (let i = 0; i < c.length; i++) c[i] = 0.035 + Math.min(1, src[i] * g) * 0.965;
      } else if (!src) c.fill(0.09);
      this.points.geometry.attributes.color.needsUpdate = true;
    }
    this.renderer.render(this.scene, this.camera);
  }
}
