// Interactive 3D book inspection before opening to read: free 360° orbit with inertia, hover parallax,
// zoom, brass magnifier support, and choreographed floating open/close animations of the front cover,
// back cover, articulating spine/headbands, parted page stacks, and 14 billowing interior leaves.

import * as THREE from 'three';
import { clamp, lerp, seg, easeInOutCubic, easeOutCubic, smoothDamp, smoothstep } from './anim.js';
import { SpineMesh, boardGeometry, blockGeometry } from './book3d.js';
import { COMMON } from './bookmats.js';
import { makeGates, ROOM_LIGHT_GLSL, roomLight } from './roomlight.js';
import { firstInside, pagesAt } from './leaves.js';
import { openPdf, renderPageToCanvas } from './pdfdoc.js';
import { canvasTexture, standInPage } from './textures.js';
import { flagsOf, shelfFlagMesh } from './markers.js';
import * as store from './store.js';

const DEG = Math.PI / 180;
const AXIS_X = new THREE.Vector3(1, 0, 0);
const AXIS_Y = new THREE.Vector3(0, 1, 0);
const AXIS_Z = new THREE.Vector3(0, 0, 1);

const ENTER_DUR = 0.72;
const EXIT_DUR = 0.66;
const LEAF_COUNT = 14;
const SEG_U = 22;
const SEG_V = 8;
const MAX_SPREAD = 128 * DEG; // total floating V-open angle between front and back covers

const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _qYaw = new THREE.Quaternion();
const _qPitch = new THREE.Quaternion();
const _qHover = new THREE.Quaternion();
const _qSway = new THREE.Quaternion();
const _e = new THREE.Euler();
const _v = new THREE.Vector3();

// Hero showcase angles cycled by the angle button (front 3/4, spine, back cover, open fan)
const VIEWS = [
  { yaw: -22 * DEG, pitch: 7 * DEG, open: null, label: '3/4 front' },
  { yaw: 72 * DEG, pitch: 4 * DEG, open: null, label: 'Spine' },
  { yaw: 162 * DEG, pitch: 7 * DEG, open: null, label: 'Back cover' },
  { yaw: -10 * DEG, pitch: 11 * DEG, open: 1, label: 'Floating pages' },
];

// ------------------------------------------------------------------------------------------- floating leaf shader
const LEAF_VERT = /* glsl */ `
varying vec2 vUv;
varying vec3 vP;
varying vec3 vN;
void main() {
  vUv = uv;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vP = wp.xyz;
  vN = normalize(mat3(modelMatrix) * normal);
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const LEAF_FRAG = /* glsl */ `
${COMMON}
${ROOM_LIGHT_GLSL}
uniform sampler2D frontMap;
uniform sampler2D backMap;
uniform vec3 tint;
uniform float rough;
uniform float transmit;
uniform float fanOpen;
uniform float dusk;
varying vec2 vUv;
varying vec3 vP;
varying vec3 vN;

vec3 darkPage(vec3 c) {
  float l = dot(c, vec3(0.299, 0.587, 0.114));
  float up = pow(clamp((0.87 - l) / 0.8, 0.0, 1.0), 1.2);
  vec3 hue = c - vec3(l);
  float sat = smoothstep(0.05, 0.22, max(abs(hue.r), max(abs(hue.g), abs(hue.b))));
  return vec3(0.0235, 0.0225, 0.021) + up * vec3(0.63, 0.605, 0.55) + hue * 0.75 * sat;
}

void main() {
  vec3 N = normalize(vN);
  if (!gl_FrontFacing) N = -N;
  vec3 V = normalize(cameraPosition - vP);
  vec2 puv = gl_FrontFacing ? vUv : vec2(1.0 - vUv.x, vUv.y);
  vec2 ouv = vec2(1.0 - puv.x, puv.y);
  vec3 page = gl_FrontFacing ? texture2D(frontMap, puv).rgb : texture2D(backMap, puv).rgb;
  vec3 other = gl_FrontFacing ? texture2D(backMap, ouv).rgb : texture2D(frontMap, ouv).rgb;
  vec3 col = mix(page, page * mix(vec3(1.0), other, 0.08), 1.0);
  // subtle paper cut-edge micro-shading & spine gutter depth so every leaf separates cleanly
  vec2 edge = min(vUv, 1.0 - vUv);
  float cutRim = exp(-min(edge.x, edge.y) * 52.0);
  float rim = exp(-min(edge.x, edge.y) * 16.0);
  vec3 base = col * tint * mix(vec3(1.0), vec3(0.95, 0.92, 0.87), rim * 0.48) * (1.0 - 0.065 * cutRim);
  if (dusk > 0.01) base = mix(base, darkPage(col), dusk);

  vec2 gate;
  vec3 glint;
  vec3 E = roomLightAt(vP, N, N, V, rough, gate, glint);
  // Backlight transmission only lifts shaded backs of thin floating leaves (never blows out sunlit faces or solid stacks)
  if (transmit > 0.001) {
    vec2 gateB;
    vec3 glintB;
    vec3 Eb = roomLightAt(vP, -N, -N, V, 0.92, gateB, glintB);
    float frontLit = clamp(max(E.r, max(E.g, E.b)), 0.0, 0.9);
    E += Eb * transmit * (1.0 - frontLit * 0.72) * (1.0 - 0.85 * dusk);
  }
  E = folioAdapt(E);

  float gutter = mix(0.62, 1.0, smoothstep(0.0, 0.24, vUv.x));
  float pocket = mix(mix(0.76, 1.0, smoothstep(0.0, 0.42, vUv.x)), 1.0, clamp(fanOpen, 0.0, 1.0));
  float depthTone = mix(0.92, 1.0, smoothstep(0.0, 0.88, vUv.x));
  vec3 c = base * E * gutter * pocket * depthTone + 0.01 * glint;
  gl_FragColor = vec4(folioOut(c), 1.0);
}`;

// ------------------------------------------------------------------------------------------- soft levitation shadow
const SHADOW_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv * 2.0 - 1.0;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const SHADOW_FRAG = /* glsl */ `
${COMMON}
uniform float strength;
uniform float darkness;
varying vec2 vUv;
void main() {
  float r2 = dot(vUv, vUv);
  if (r2 >= 0.98) discard;
  float core = exp(-r2 * 6.5) * 0.6 + exp(-r2 * 2.8) * 0.4;
  float edge = smoothstep(0.96, 0.14, r2);
  float a = core * edge * strength * darkness;
  a = max(0.0, a + (folioHash(gl_FragCoord.xy) - 0.5) / 255.0);
  gl_FragColor = vec4(0.0, 0.0, 0.0, a);
}`;

// ------------------------------------------------------------------------------------------- half-block geometry
const BLOCK_NL = 6;
const BLOCK_X = [0, 0.06, 0.13, 0.21, 0.34];

/**
 * A partial slice [f0 .. f1] of the rounded page block (book frame), used for the front and back
 * page stacks when the book floats open. `zRef` shifts Z so the slice pivots cleanly at its board.
 */
function halfBlockGeometry(d, f0, f1, zRef) {
  const { tp, rd, Wp, Hp } = d;
  const xs = [...BLOCK_X, Wp];
  const lines = d.leaves / 128;
  const pos = [];
  const nor = [];
  const uv = [];
  const idx = [];
  const n = xs.length;
  for (const side of [1, -1]) {
    const base = pos.length / 3;
    for (let l = 0; l <= BLOCK_NL; l++) {
      const f = lerp(f0, f1, l / BLOCK_NL);
      const q = 2 * f - 1;
      for (const x of xs) {
        pos.push(x - rd * (1 - q * q), (side * Hp) / 2, f * tp - 0.09 * q * Math.exp((-x * x) / 0.03) - zRef);
        nor.push(0, side, 0);
        uv.push(x / 12, f * lines);
      }
    }
    for (let l = 0; l < BLOCK_NL; l++)
      for (let i = 0; i < n - 1; i++) {
        const a = base + l * n + i;
        const b = a + n;
        if (side > 0) idx.push(a, b, a + 1, a + 1, b, b + 1);
        else idx.push(a, a + 1, b, a + 1, b + 1, b);
      }
  }
  const fore = pos.length / 3;
  for (let l = 0; l <= BLOCK_NL; l++) {
    const f = lerp(f0, f1, l / BLOCK_NL);
    const q = 2 * f - 1;
    const lean = (4 * rd * q) / tp;
    const k = 1 / Math.hypot(1, lean);
    for (const side of [-1, 1]) {
      pos.push(Wp - rd * (1 - q * q), (side * Hp) / 2, f * tp - zRef);
      nor.push(k, 0, -lean * k);
      uv.push(side < 0 ? 0 : Hp / 12, f * lines);
    }
    if (l < BLOCK_NL) {
      const a = fore + l * 2;
      idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}

/** Shared subdivided curved leaf geometry (SEG_U × SEG_V). */
function makeLeafGeometry() {
  const cols = SEG_U + 1;
  const rows = SEG_V + 1;
  const count = cols * rows;
  const pos = new Float32Array(count * 3);
  const nor = new Float32Array(count * 3);
  const uv = new Float32Array(count * 2);
  const idx = [];
  for (let j = 0; j < rows; j++) {
    const v = j / SEG_V;
    for (let i = 0; i < cols; i++) {
      const u = i / SEG_U;
      const k = j * cols + i;
      uv[k * 2] = u;
      uv[k * 2 + 1] = v;
      nor[k * 3 + 2] = 1;
    }
  }
  for (let j = 0; j < SEG_V; j++)
    for (let i = 0; i < SEG_U; i++) {
      const a = j * cols + i;
      const b = a + 1;
      const c = a + cols;
      const d = c + 1;
      idx.push(a, b, c, b, d, c);
    }
  const g = new THREE.BufferGeometry();
  const pa = new THREE.BufferAttribute(pos, 3);
  pa.setUsage(THREE.DynamicDrawUsage);
  const na = new THREE.BufferAttribute(nor, 3);
  na.setUsage(THREE.DynamicDrawUsage);
  g.setAttribute('position', pa);
  g.setAttribute('normal', na);
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}

function makeFloatLeafMaterial(frontMap, backMap, paper, gates, { solid = false } = {}) {
  const u = {
    ...roomLight,
    ...gates,
    frontMap: { value: frontMap },
    backMap: { value: backMap },
    tint: { value: paper.tint.clone() },
    rough: { value: clamp(paper.roughness || 0.86, 0.25, 0.96) },
    transmit: { value: solid ? 0 : clamp((paper.transmit || 0.34) * 0.22, 0.03, 0.14) },
    fanOpen: { value: 0 },
    dusk: { value: 0 },
  };
  return new THREE.ShaderMaterial({
    uniforms: u,
    vertexShader: LEAF_VERT,
    fragmentShader: LEAF_FRAG,
    side: solid ? THREE.FrontSide : THREE.DoubleSide,
    polygonOffset: solid,
    polygonOffsetFactor: solid ? -1 : 0,
    polygonOffsetUnits: solid ? -1 : 0,
  });
}

function heroQuaternion(yaw, pitch, out = new THREE.Quaternion()) {
  _qYaw.setFromAxisAngle(AXIS_Y, yaw);
  _qPitch.setFromAxisAngle(AXIS_X, pitch);
  return out.copy(_qYaw).multiply(_qPitch).normalize();
}

// ------------------------------------------------------------------------------------------- Inspect controller
export class Inspect {
  constructor(app) {
    this.app = app;
    this.root = new THREE.Group();
    this.root.name = 'inspect';
    this.root.visible = false;
    app.scene.add(this.root);

    // soft radial shadow floating below the book
    const sg = new THREE.PlaneGeometry(2, 2);
    this.shadowMat = new THREE.ShaderMaterial({
      uniforms: {
        strength: { value: 0 },
        darkness: { value: 0.28 },
      },
      vertexShader: SHADOW_VERT,
      fragmentShader: SHADOW_FRAG,
      transparent: true,
      depthWrite: false,
    });
    this.shadowMesh = new THREE.Mesh(sg, this.shadowMat);
    this.shadowMesh.rotation.x = -Math.PI / 2;
    this.shadowMesh.renderOrder = -3;
    this.shadowMesh.visible = false;
    app.scene.add(this.shadowMesh);

    this.gates = makeGates();
    this.gates.foot.value = -1e4;

    this.active = false;
    this.phase = null; // 'entering' | 'inspecting' | 'exiting'
    this.entry = null;
    this.meta = null;
    this.d = null;
    this.visit = null;
    this.rig = null;
    this.previewTex = [];
    this.fallbackTex = [];

    // orbit, zoom, hover parallax, floating openness & inertia
    this.orbitQuat = new THREE.Quaternion();
    this.targetQuat = new THREE.Quaternion();
    this.snapping = false;
    this.viewIndex = 0;
    this.angVelX = 0;
    this.angVelY = 0;
    this.spinLag = 0;
    this.spinLagV = { v: 0 };

    this.zoom = 1;
    this.zoomTarget = 1;
    this.zoomV = { v: 0 };

    this.hoverX = 0;
    this.hoverY = 0;
    this.hoverTiltX = 0;
    this.hoverTiltY = 0;
    this.hoverVX = { v: 0 };
    this.hoverVY = { v: 0 };

    this.open = 0;
    this.openTarget = 0;
    this.openV = { v: 0 };
    this.dragLift = 0;
    this.dragLiftV = { v: 0 };
    this.floatClock = 0;
    this.tl = 0;
    this.enterPos = new THREE.Vector3();
    this.enterQuat = new THREE.Quaternion();
    this.enterScale = 0.8;
    this.exitPos = new THREE.Vector3();
    this.exitQuat = new THREE.Quaternion();
    this.exitScale = 1;
    this.exitOpen = 0;
    this.afterExit = null;

    this.pointers = new Map();
    this.dragging = false;
    this.pinch = null;
    this.lastTap = { t: 0, x: 0, y: 0 };
    this.raycaster = new THREE.Raycaster();
  }

  // ------------------------------------------------------------------ framing
  centerPose() {
    const { app, d } = this;
    const z = -22; // brought gracefully closer than SHELF_Z (-36) for tactile presence
    const tanH = Math.tan((app.camera.fov * DEG) / 2);
    const dist = app.cameraBase.z - z;
    const visH = 2 * tanH * dist;
    const visW = visH * app.camera.aspect;
    // leave comfortable headroom for top bar & bottom inspect capsule
    const availH = visH * (app.width < 640 ? 0.56 : 0.62);
    const availW = visW * (app.width < 640 ? 0.72 : 0.58);
    const sH = availH / Math.max(d.Hc, 18);
    const sW = availW / Math.max(d.closedW * 1.35, 16);
    const scale = clamp(Math.min(sH, sW), 0.55, 1.28);
    const y = app.cameraBase.y + visH * 0.012;
    return { pos: new THREE.Vector3(0, y, z), scale, visH };
  }

  shelfPoseOf(entry) {
    const slot = entry.slot;
    return {
      pos: slot.position.clone(),
      quat: new THREE.Quaternion().setFromEuler(_e.set(0, slot.rotation.y, 0)),
      scale: slot.scale.x,
    };
  }

  // ------------------------------------------------------------------ lifecycle
  enter(entry) {
    if (!entry) return;
    if (this.active) this.finishExit();
    const { app } = this;
    app.clearPeek();
    app.ui.closePanel();
    app.ui.closePopovers();
    app.shelf.buildModel(entry);
    app.shelf.ensureCover(entry);

    this.entry = entry;
    this.meta = entry.meta;
    this.d = entry.d;
    this.active = true;
    this.phase = 'entering';
    this.tl = 0;
    this.floatClock = 0;
    this.afterExit = null;
    this.pointers.clear();
    this.dragging = false;
    this.pinch = null;
    this.angVelX = this.angVelY = 0;
    this.spinLag = this.spinLagV.v = 0;
    this.zoom = this.zoomTarget = 1;
    this.zoomV.v = 0;
    this.hoverX = this.hoverY = this.hoverTiltX = this.hoverTiltY = 0;
    this.hoverVX.v = this.hoverVY.v = 0;
    this.open = 0;
    this.openTarget = 0;
    this.openV.v = 0;
    this.dragLift = this.dragLiftV.v = 0;
    this.viewIndex = 0;
    this.snapping = false;
    heroQuaternion(VIEWS[0].yaw, VIEWS[0].pitch, this.orbitQuat);

    const sp = this.shelfPoseOf(entry);
    this.enterPos.copy(sp.pos);
    this.enterQuat.copy(sp.quat);
    this.enterScale = sp.scale;

    this.buildRig(entry);
    this.root.position.copy(sp.pos);
    this.root.quaternion.copy(sp.quat);
    this.root.scale.setScalar(sp.scale);
    this.root.visible = true;
    this.shadowMesh.visible = true;
    this.shadowMat.uniforms.strength.value = 0;

    app.shelf.hiddenEntry = entry;
    app.shelf.openGapWidth = this.d.closedW * 0.92;
    if (app.theme === 'color') app.setTheme(entry.look);
    app.ui.setInspect(true, this);
    app.ui.syncInspect(this.openTarget);
    this.loadPreviewPages();
    app.invalidate();
  }

  exit({ thenSelect = null } = {}) {
    if (!this.active || this.phase === 'exiting') return;
    const { app } = this;
    if (app.magnifier.enabled) app.toggleMagnifier();
    app.ui.closePanel();
    app.ui.closePopovers();
    this.pointers.clear();
    this.dragging = false;
    this.pinch = null;
    this.afterExit = thenSelect;
    this.showShelf(true);
    this.phase = 'exiting';
    this.tl = 0;
    this.exitPos.copy(this.root.position);
    this.exitQuat.copy(this.root.quaternion);
    this.exitScale = this.root.scale.x;
    this.exitOpen = this.open;
    this.openTarget = 0;
    this.angVelX = this.angVelY = 0;
    app.ui.setInspect(false);
    app.invalidate();
  }

  /** Immediately tear down Inspect (e.g. when deleting the inspected book or handing off to Reader). */
  exitImmediate({ keepHidden = false } = {}) {
    if (!this.active) return;
    const { app } = this;
    this.visit = null;
    this.disposeRig();
    this.root.visible = false;
    this.shadowMesh.visible = false;
    this.pointers.clear();
    this.dragging = false;
    this.pinch = null;
    this.active = false;
    this.phase = null;
    if (!keepHidden) {
      this.showShelf(true);
      app.shelf.hiddenEntry = null;
      app.shelf.openGap = 0;
      app.stage.strength = 1;
      app.ui.setInspect(false);
    }
    this.entry = null;
    this.meta = null;
    this.d = null;
    app.invalidate();
  }

  finishExit() {
    const { app, afterExit } = this;
    const prevId = this.entry && this.entry.meta.id;
    this.exitImmediate({ keepHidden: false });
    if (app.libraryDirty) {
      app.libraryDirty = false;
      app.loadLibrary(afterExit || prevId);
      return;
    }
    if (afterExit) app.shelf.selectById(afterExit);
    if (app.theme === 'color') app.setTheme(app.shelf.entries[app.shelf.selected]?.look);
    app.invalidate();
  }

  /** Seamlessly hand off directly from the current 3D inspect pose into the open 3D Reader. */
  openToRead({ at = null } = {}) {
    if (!this.active || !this.entry) return;
    const { app, entry } = this;
    if (app.magnifier.enabled) app.toggleMagnifier();
    app.ui.closePanel();
    app.ui.closePopovers();
    const fromPose = {
      pos: this.root.position.clone(),
      quat: this.root.quaternion.clone(),
      scale: this.root.scale.x,
    };
    const fromOpen = clamp(this.open * (MAX_SPREAD / Math.PI), 0, 0.72);
    this.exitImmediate({ keepHidden: true });
    app.reader.open(entry, { at, fromPose, fromOpen });
  }

  showShelf(on) {
    const { app } = this;
    app.shelf.group.visible = on;
    app.stage.mesh.visible = on;
    app.stage.stale = true;
  }

  // ------------------------------------------------------------------ articulated 3D book rig
  buildRig(entry) {
    this.disposeRig();
    const { d, mats, model } = entry;
    const hurt = model && model.hurt;
    const paper = this.app.paperFor(entry.meta);
    const gilt = paper.skin?.[3];
    const tone = gilt ? '#212b52' : entry.meta.pageTone || '#' + paper.tint.getHexString();

    // Pure-white ground on fallback stand-in pages so multiplying by paper.tint matches real PDF pages 1:1
    const fallbackA = canvasTexture(standInPage(d.Wp / d.Hp, { tone: gilt ? '#212b52' : '#ffffff', lines: !gilt }), { aniso: this.app.maxAniso });
    const fallbackB = canvasTexture(standInPage(d.Wp / d.Hp, { tone: gilt ? '#212b52' : '#ffffff', lines: !gilt }), { aniso: this.app.maxAniso });
    this.fallbackTex = [fallbackA, fallbackB];
    this.previewTex = [];

    const anchor = new THREE.Group();
    anchor.position.copy(d.center).multiplyScalar(-1);
    this.root.add(anchor);

    const hingePivot = new THREE.Group();
    hingePivot.position.set(0, 0, d.tp / 2);
    anchor.add(hingePivot);

    // spineFrame restores exact book3d.js local coordinates (back board at z = -bt/2, front at z = tp + bt/2)
    const spineFrame = new THREE.Group();
    spineFrame.position.set(0, 0, -d.tp / 2);
    hingePivot.add(spineFrame);

    // 1. Back cover board (uses Folio's exact boardGeometry + live cloth/endpaper/back materials)
    const backBoard = new THREE.Mesh(boardGeometry(d.Wc, d.Hc, d.bt, 1, hurt), [mats.cloth, mats.endpaper, mats.back]);
    backBoard.position.set(d.jb + d.Wc / 2, 0, -d.bt / 2);
    spineFrame.add(backBoard);

    // 2. Front cover pivot + front board (pivots cleanly around (0, 0, tp/2) matching SpineMesh)
    const frontBoardPivot = new THREE.Group();
    frontBoardPivot.position.set(0, 0, d.tp / 2);
    spineFrame.add(frontBoardPivot);

    const frontBoard = new THREE.Mesh(boardGeometry(d.Wc, d.Hc, d.bt, -1, hurt), [mats.cloth, mats.endpaper, mats.cover]);
    frontBoard.position.set(d.jb + d.Wc / 2, 0, d.tp / 2 + d.bt / 2);
    frontBoard.rotation.y = Math.PI;
    frontBoardPivot.add(frontBoard);

    // 3. Articulating case spine + silk headbands
    const spine = new SpineMesh(d, mats.spine, mats.cloth, mats.headband);
    spine.hurt = hurt;
    spine.update(Math.PI, 0);
    spineFrame.add(spine.mesh);
    if (spine.band) spineFrame.add(spine.band.mesh);

    // 4. Solid closed page block (always shown while shut — never splits accidentally during 360° spins!)
    const closedBlock = new THREE.Mesh(blockGeometry(d), mats.edge);
    spineFrame.add(closedBlock);

    // 5. Full-thickness split front & back page stacks (0..0.49 and 0.51..1.00 — zero missing middle stripe!)
    // Inner paper faces sit strictly recessed inside the rounded fore-edge & spine (x = Wp/2 - rd, inset 0.08 cm)
    // so they never poke past the fore-edge or head/tail at any 360° angle.
    const faceW = Math.max(1, d.Wp - 0.14);
    const faceH = Math.max(1, d.Hp - 0.08);
    const faceX = d.Wp / 2 - d.rd;

    const backHalfPivot = new THREE.Group();
    backHalfPivot.position.set(0, 0, 0);
    spineFrame.add(backHalfPivot);
    const backStack = new THREE.Mesh(halfBlockGeometry(d, 0, 0.49, 0), mats.edge);
    const backFaceMat = makeFloatLeafMaterial(fallbackA, fallbackB, paper, this.gates, { solid: true });
    const backFaceGeo = new THREE.PlaneGeometry(faceW, faceH);
    const backFace = new THREE.Mesh(backFaceGeo, backFaceMat);
    backFace.position.set(faceX, 0, 0.49 * d.tp + 0.006);
    const outerFaceMat = makeFloatLeafMaterial(fallbackB, fallbackA, paper, this.gates, { solid: true });
    const backOuterGeo = new THREE.PlaneGeometry(faceW, faceH);
    const backOuterFace = new THREE.Mesh(backOuterGeo, outerFaceMat);
    backOuterFace.position.set(d.Wp / 2, 0, -0.004);
    backOuterFace.rotation.y = Math.PI;
    backHalfPivot.add(backStack, backFace, backOuterFace);
    backHalfPivot.visible = false;

    const frontHalfPivot = new THREE.Group();
    frontHalfPivot.position.set(0, 0, d.tp / 2); // relative to frontBoardPivot → z = tp
    frontBoardPivot.add(frontHalfPivot);
    const frontStack = new THREE.Mesh(halfBlockGeometry(d, 0.51, 1.0, d.tp), mats.edge);
    const frontFaceMat = makeFloatLeafMaterial(fallbackB, fallbackA, paper, this.gates, { solid: true });
    const frontFaceGeo = new THREE.PlaneGeometry(faceW, faceH);
    const frontFace = new THREE.Mesh(frontFaceGeo, frontFaceMat);
    frontFace.position.set(faceX, 0, -0.49 * d.tp - 0.006);
    frontFace.rotation.y = Math.PI;
    const frontOuterGeo = new THREE.PlaneGeometry(faceW, faceH);
    const frontOuterFace = new THREE.Mesh(frontOuterGeo, outerFaceMat);
    frontOuterFace.position.set(d.Wp / 2, 0, 0.004);
    frontHalfPivot.add(frontStack, frontFace, frontOuterFace);
    frontHalfPivot.visible = false;

    // 6. 14 curved, individually breathing & billowing interior leaves emerging smoothly from the center seam
    const leavesGroup = new THREE.Group();
    leavesGroup.position.set(0, 0, d.tp / 2);
    spineFrame.add(leavesGroup);
    leavesGroup.visible = false;

    const leaves = [];
    for (let k = 0; k < LEAF_COUNT; k++) {
      const geo = makeLeafGeometry();
      const mat = makeFloatLeafMaterial(k % 2 ? fallbackA : fallbackB, k % 2 ? fallbackB : fallbackA, paper, this.gates);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.frustumCulled = false;
      leavesGroup.add(mesh);
      leaves.push({
        k,
        geo,
        mat,
        mesh,
        phase: k * 0.618034 * Math.PI * 2,
      });
    }

    // 7. Bookmark flags protruding from the closed head edge
    const flagHolder = new THREE.Group();
    const fl = shelfFlagMesh(d, flagsOf(entry.meta));
    if (fl) flagHolder.add(fl.mesh);
    spineFrame.add(flagHolder);

    this.rig = {
      anchor,
      hingePivot,
      spineFrame,
      backBoard,
      frontBoardPivot,
      frontBoard,
      spine,
      closedBlock,
      backHalfPivot,
      backStack,
      backFace,
      backFaceMat,
      backOuterFace,
      frontHalfPivot,
      frontStack,
      frontFace,
      frontFaceMat,
      frontOuterFace,
      outerFaceMat,
      leavesGroup,
      leaves,
      flagHolder,
      flagMesh: fl ? fl.mesh : null,
      hurt,
      pickables: [frontBoard, backBoard, spine.mesh, closedBlock, backStack, frontStack, ...leaves.map((l) => l.mesh)],
    };
    this.updateArticulation(0);
  }

  /** Refresh paper tone/roughness/hurt corners live if edited in "About this book" while inspecting. */
  refreshAppearance() {
    if (!this.active || !this.rig || !this.entry) return;
    const { entry, rig, d } = this;
    const paper = this.app.paperFor(entry.meta);
    const hurt = entry.model && entry.model.hurt;
    if (hurt && (!rig.hurt || Math.abs(rig.hurt.wear - hurt.wear) > 0.004)) {
      rig.backBoard.geometry.dispose();
      rig.backBoard.geometry = boardGeometry(d.Wc, d.Hc, d.bt, 1, hurt);
      rig.frontBoard.geometry.dispose();
      rig.frontBoard.geometry = boardGeometry(d.Wc, d.Hc, d.bt, -1, hurt);
      rig.spine.hurt = rig.hurt = hurt;
      rig.spine.key = '';
    }
    for (const m of [rig.backFaceMat, rig.frontFaceMat, rig.outerFaceMat]) {
      m.uniforms.tint.value.copy(paper.tint);
      m.uniforms.rough.value = clamp(paper.roughness || 0.86, 0.25, 0.96);
      m.uniforms.transmit.value = 0;
    }
    for (const l of rig.leaves) {
      l.mat.uniforms.tint.value.copy(paper.tint);
      l.mat.uniforms.rough.value = clamp(paper.roughness || 0.86, 0.25, 0.96);
      l.mat.uniforms.transmit.value = clamp((paper.transmit || 0.34) * 0.22, 0.03, 0.14);
    }
    this.app.invalidate();
  }

  /** Lazily render up to 4 real pages from the book so floating interior leaves show real typography. */
  async loadPreviewPages() {
    const visit = (this.visit = {});
    const meta = this.meta;
    const d = this.d;
    if (!meta || !d) return;
    let doc = null;
    try {
      const blob = await store.getFile(meta.id);
      if (!blob || this.visit !== visit || !this.active) return;
      doc = await openPdf(await blob.arrayBuffer());
      if (this.visit !== visit || !this.active) return;

      // Pick 4 real interior pages around the user's current reading spot (or book start)
      const spread = clamp(meta.spread || 0, 0, Math.max(0, d.leaves - 1));
      const { left, right } = pagesAt(d.from, d.pages, spread);
      const start = Math.max(firstInside(d.from), right || left || firstInside(d.from));
      const candidates = [];
      for (let off = 0; off < 6 && candidates.length < 4; off++) {
        const p = start + off;
        if (p >= 1 && p <= d.pages && !candidates.includes(p)) candidates.push(p);
      }
      for (let p = firstInside(d.from); candidates.length < 4 && p <= d.pages; p++) {
        if (!candidates.includes(p)) candidates.push(p);
      }

      const boxH = 512;
      const boxW = Math.max(256, Math.round(boxH * (d.Wp / d.Hp)));
      const rendered = [];
      for (const p of candidates) {
        if (this.visit !== visit || !this.active) break;
        const cv = await renderPageToCanvas(doc, p, boxW, boxH);
        if (this.visit !== visit || !this.active) break;
        const tex = canvasTexture(cv, { aniso: this.app.maxAniso });
        tex.onUpdate = () => (cv.width = cv.height = 1);
        this.previewTex.push(tex);
        rendered.push(tex);
      }

      if (this.visit === visit && this.active && this.rig && rendered.length) {
        const at = (i) => rendered[i % rendered.length];
        this.rig.frontFaceMat.uniforms.frontMap.value = at(0);
        this.rig.frontFaceMat.uniforms.backMap.value = at(0);
        this.rig.backFaceMat.uniforms.frontMap.value = at(rendered.length - 1);
        this.rig.backFaceMat.uniforms.backMap.value = at(rendered.length - 1);
        this.rig.leaves.forEach((l, i) => {
          l.mat.uniforms.frontMap.value = at(i);
          l.mat.uniforms.backMap.value = at(i + 1);
        });
        this.app.invalidate();
      }
    } catch {
      /* fallback typographic lines remain in place */
    } finally {
      if (doc) doc.destroy().catch(() => {});
    }
  }

  disposeRig() {
    if (this.rig) {
      const r = this.rig;
      r.backBoard.geometry.dispose();
      r.frontBoard.geometry.dispose();
      r.spine.geometry.dispose();
      if (r.spine.band) r.spine.band.geometry.dispose();
      r.closedBlock.geometry.dispose();
      r.backStack.geometry.dispose();
      r.backFace.geometry.dispose();
      r.backFaceMat.dispose();
      r.backOuterFace.geometry.dispose();
      r.frontStack.geometry.dispose();
      r.frontFace.geometry.dispose();
      r.frontFaceMat.dispose();
      r.frontOuterFace.geometry.dispose();
      r.outerFaceMat.dispose();
      for (const l of r.leaves) {
        l.geo.dispose();
        l.mat.dispose();
      }
      if (r.flagMesh) r.flagMesh.geometry.dispose();
      this.root.remove(r.anchor);
      this.rig = null;
    }
    for (const t of this.previewTex) t.dispose();
    for (const t of this.fallbackTex) t.dispose();
    this.previewTex = [];
    this.fallbackTex = [];
  }

  // ------------------------------------------------------------------ floating articulation & billowing leaves
  updateArticulation(t) {
    const { rig, d } = this;
    if (!rig || !d) return;

    const open = clamp(this.open, 0, 1);
    const parted = open > 0.015;

    // While shut, keep the book 100% solid and watertight during 360° spins (never split or expose mid-block seams!)
    if (!parted) {
      rig.hingePivot.rotation.y = 0;
      rig.frontBoardPivot.rotation.y = 0;
      rig.spine.update(Math.PI, 0);
      rig.closedBlock.visible = true;
      rig.backHalfPivot.visible = false;
      rig.frontHalfPivot.visible = false;
      rig.leavesGroup.visible = false;
      if (rig.flagHolder) rig.flagHolder.visible = true;
      return;
    }

    const eased = easeInOutCubic(open);
    const floatAmt = smoothstep(0.06, 0.42, open);
    const dusk = this.app.lighting.store.dark ? smoothstep(0.12, 0.55, open) : 0;

    // Independent staggered floating modulation for front cover vs back cover — strictly scaled by floatAmt
    const frontWave = floatAmt * (0.044 * Math.sin(t * 1.38) + 0.016 * Math.sin(t * 2.7 + 1.1) + this.spinLag * 0.11);
    const backWave = floatAmt * (0.042 * Math.sin(t * 1.2 + 2.15) + 0.015 * Math.cos(t * 2.35) - this.spinLag * 0.09);

    const frontOpen = clamp(eased * MAX_SPREAD * 0.52 + frontWave, 0.008, 82 * DEG);
    const backOpen = clamp(eased * MAX_SPREAD * 0.48 + backWave, 0.008, 78 * DEG);
    const totalOpen = clamp(frontOpen + backOpen, 0.016, 160 * DEG);

    // Rotate the whole hinge frame by +backOpen so back cover swings backward while front cover swings forward!
    rig.hingePivot.rotation.y = backOpen;
    rig.frontBoardPivot.rotation.y = -totalOpen;
    rig.spine.update(Math.PI - totalOpen, clamp(totalOpen / Math.PI, 0, 1));

    rig.closedBlock.visible = false;
    rig.backHalfPivot.visible = true;
    rig.frontHalfPivot.visible = true;
    if (rig.flagHolder) rig.flagHolder.visible = false;

    // Gentle air-cushion gap between covers and their adjacent page stacks, bounded so covers never pass through stacks
    const maxGap = Math.min(0.22, totalOpen * 0.16);
    const gapB = clamp(backOpen * 0.2 + floatAmt * 0.024 * Math.sin(t * 1.6 + 0.9), 0, maxGap);
    const gapF = clamp(frontOpen * 0.2 + floatAmt * 0.024 * Math.cos(t * 1.5 + 0.3), 0, maxGap);
    rig.backHalfPivot.rotation.y = -gapB;
    rig.frontHalfPivot.rotation.y = gapF;

    rig.backFaceMat.uniforms.fanOpen.value = open;
    rig.frontFaceMat.uniforms.fanOpen.value = open;
    rig.outerFaceMat.uniforms.fanOpen.value = open;
    rig.backFaceMat.uniforms.dusk.value = dusk;
    rig.frontFaceMat.uniforms.dusk.value = dusk;
    rig.outerFaceMat.uniforms.dusk.value = dusk;

    // Interior floating leaves only fan out once there is real angular breathing room between the two stacks
    const edgePad = Math.min(0.055, totalOpen * 0.07);
    const angMin = gapB + edgePad;
    const angMax = totalOpen - gapF - edgePad;
    const span = angMax - angMin;
    rig.leavesGroup.visible = span > 0.04;
    if (!rig.leavesGroup.visible) return;

    const slot = span / (LEAF_COUNT + 1); // exact angular corridor per leaf
    const maxWaveAngle = slot * 0.36; // guaranteed collision-free: no leaf can ever cross a neighbor!
    const roomScale = clamp(span / 1.35, 0, 1); // scales curvature cleanly with actual opening width

    const cols = SEG_U + 1;
    const rows = SEG_V + 1;
    const Wp = d.Wp - 0.14; // recessed cleanly inside the rounded block edges
    const Hp = d.Hp - 0.08;

    for (let idx = 0; idx < LEAF_COUNT; idx++) {
      const leaf = rig.leaves[idx];
      const u = (idx + 0.5) / LEAF_COUNT; // 0 = near back stack … 1 = near front stack
      const uFan = lerp(u, 0.5 - 0.5 * Math.cos(u * Math.PI), 0.18);
      const midWeight = Math.sin(u * Math.PI); // strongest float wave on central leaves

      // Travelling harmonic wave + inertial spin lag, strictly bounded inside each leaf's angular corridor
      const rawWave =
        floatAmt * (0.65 * Math.sin(t * 1.6 - idx * 0.5) + 0.25 * Math.sin(t * 3.0 + idx * 0.9)) * (0.45 + 0.55 * midWeight) +
        floatAmt * clamp(this.spinLag * 1.4, -0.75, 0.75) * (0.35 + 0.65 * midWeight);
      const wave = clamp(rawWave, -1, 1) * maxWaveAngle;

      const theta = angMin + span * uFan + wave;
      const ct = Math.cos(theta);
      const st = Math.sin(theta);

      // Seated cleanly at the center seam between the 0..0.49 back stack and 0.51..1.00 front stack
      const rOff = (u - 0.5) * d.tp * 0.03;
      const rootX = -rOff * st - d.rd * (1 - 0.45 * roomScale);
      const rootZ = rOff * ct;

      // Physically bounded curvature: proportional to available gap `roomScale` so leaves never clip neighbors or stacks
      const sideSign = (u - 0.5) * 2; // -1 back side … +1 front side
      const maxOut = Math.min(Wp * 0.055, slot * Wp * 0.42);
      const archAmp = maxOut * (0.52 * sideSign + 0.18 * Math.sin(t * 1.38 - idx * 0.55)) * roomScale;
      const billowAmp = maxOut * (0.38 * (0.45 + 0.55 * midWeight) + 0.28 * Math.abs(this.spinLag) * floatAmt) * roomScale;
      const lagAmp = maxOut * 0.35 * clamp(this.spinLag, -1, 1) * floatAmt * roomScale;
      const wavePhase = t * 2.05 - idx * 0.62;

      const pos = leaf.geo.attributes.position.array;
      const nor = leaf.geo.attributes.normal.array;

      for (let j = 0; j < rows; j++) {
        const vn = (j / SEG_V) * 2 - 1; // -1 bottom … +1 top
        const py = vn * (Hp * 0.5);
        for (let i = 0; i < cols; i++) {
          const s = i / SEG_U;
          const arch = archAmp * Math.sin(Math.PI * Math.pow(s, 0.78));
          const corner = Math.sin(wavePhase - s * 2.2 + vn * 1.05);
          const out = arch + billowAmp * s * s * corner + lagAmp * s * s;
          const shrink = 1 - 0.14 * Math.min(0.25, (out / Wp) * (out / Wp));
          const along = s * Wp * shrink;

          const o = (j * cols + i) * 3;
          pos[o] = rootX + along * ct - out * st;
          pos[o + 1] = py;
          pos[o + 2] = rootZ + along * st + out * ct;
        }
      }

      // Smooth central-difference vertex normals across the curved sheet
      for (let j = 0; j < rows; j++) {
        const j0 = Math.max(0, j - 1);
        const j1 = Math.min(SEG_V, j + 1);
        for (let i = 0; i < cols; i++) {
          const i0 = Math.max(0, i - 1);
          const i1 = Math.min(SEG_U, i + 1);
          const a = (j * cols + i0) * 3;
          const b = (j * cols + i1) * 3;
          const c = (j0 * cols + i) * 3;
          const e = (j1 * cols + i) * 3;
          const ux = pos[b] - pos[a];
          const uy = pos[b + 1] - pos[a + 1];
          const uz = pos[b + 2] - pos[a + 2];
          const vx = pos[e] - pos[c];
          const vy = pos[e + 1] - pos[c + 1];
          const vz = pos[e + 2] - pos[c + 2];
          let nx = uy * vz - uz * vy;
          let ny = uz * vx - ux * vz;
          let nz = ux * vy - uy * vx;
          const l = Math.hypot(nx, ny, nz) || 1;
          const o = (j * cols + i) * 3;
          nor[o] = nx / l;
          nor[o + 1] = ny / l;
          nor[o + 2] = nz / l;
        }
      }

      leaf.geo.attributes.position.needsUpdate = true;
      leaf.geo.attributes.normal.needsUpdate = true;
      leaf.mat.uniforms.fanOpen.value = open;
      leaf.mat.uniforms.dusk.value = dusk;
    }
  }

  // ------------------------------------------------------------------ UI actions
  toggleFloat() {
    if (!this.active) return;
    this.setOpenTarget(this.openTarget > 0.25 ? 0 : 1);
  }

  setOpenTarget(v) {
    if (!this.active) return;
    this.openTarget = clamp(v, 0, 1);
    this.app.ui.syncInspect(this.openTarget);
    this.app.invalidate();
  }

  cycleView() {
    if (!this.active) return;
    this.viewIndex = (this.viewIndex + 1) % VIEWS.length;
    const v = VIEWS[this.viewIndex];
    heroQuaternion(v.yaw, v.pitch, this.targetQuat);
    this.snapping = true;
    this.angVelX = this.angVelY = 0;
    if (v.open != null) this.setOpenTarget(v.open);
    this.app.invalidate();
  }

  resetView() {
    if (!this.active) return;
    this.viewIndex = 0;
    heroQuaternion(VIEWS[0].yaw, VIEWS[0].pitch, this.targetQuat);
    this.snapping = true;
    this.angVelX = this.angVelY = 0;
    this.zoomTarget = 1;
    this.app.invalidate();
  }

  // ------------------------------------------------------------------ frame update
  update(dt) {
    if (!this.active || !this.rig) return false;
    this.tl += dt;
    this.floatClock += dt;
    const t = this.floatClock;
    const { app, d } = this;
    const center = this.centerPose();

    if (this.phase === 'entering') {
      const k = seg(this.tl, 0, ENTER_DUR, easeInOutCubic);
      const gap = seg(this.tl, 0.05, ENTER_DUR * 0.88, easeInOutCubic);
      this.root.position.lerpVectors(this.enterPos, center.pos, k);
      this.root.quaternion.copy(this.enterQuat).slerp(this.orbitQuat, k);
      this.root.scale.setScalar(lerp(this.enterScale, center.scale, k));
      app.shelf.openGap = gap;
      app.stage.strength = 1 - k;
      this.shadowMat.uniforms.strength.value = smoothstep(0.35, 1, k);
      if (this.tl >= ENTER_DUR) {
        this.phase = 'inspecting';
        this.showShelf(false);
        app.stage.strength = 0;
      }
    } else if (this.phase === 'exiting') {
      const sp = this.shelfPoseOf(this.entry);
      const k = seg(this.tl, 0, EXIT_DUR, easeInOutCubic);
      const shut = seg(this.tl, 0, EXIT_DUR * 0.62, easeOutCubic);
      this.open = this.exitOpen * (1 - shut);
      this.root.position.lerpVectors(this.exitPos, sp.pos, k);
      this.root.quaternion.copy(this.exitQuat).slerp(sp.quat, k);
      this.root.scale.setScalar(lerp(this.exitScale, sp.scale, k));
      app.shelf.openGap = 1 - seg(this.tl, 0.1, EXIT_DUR * 0.85, easeInOutCubic);
      app.stage.strength = k;
      this.shadowMat.uniforms.strength.value = 1 - smoothstep(0, 0.55, k);
      this.updateArticulation(t);
      this.placeShadow(center, 0);
      if (this.tl >= EXIT_DUR) {
        this.finishExit();
        return true;
      }
      return true;
    } else {
      // Inspecting: free 360° inertial orbit + smooth preset slerp + hover parallax + organic levitation
      if (this.snapping) {
        const s = 1 - Math.exp(-dt * 8.5);
        this.orbitQuat.slerp(this.targetQuat, s);
        if (1 - Math.abs(this.orbitQuat.dot(this.targetQuat)) < 1e-5) {
          this.orbitQuat.copy(this.targetQuat);
          this.snapping = false;
        }
      } else if (!this.dragging) {
        if (Math.abs(this.angVelY) > 1e-4 || Math.abs(this.angVelX) > 1e-4) {
          _qYaw.setFromAxisAngle(AXIS_Y, this.angVelY * dt);
          _qPitch.setFromAxisAngle(AXIS_X, this.angVelX * dt);
          this.orbitQuat.premultiply(_qYaw).premultiply(_qPitch).normalize();
          const damp = Math.exp(-dt * 4.2);
          this.angVelY *= damp;
          this.angVelX *= damp;
          if (Math.hypot(this.angVelX, this.angVelY) < 0.002) this.angVelX = this.angVelY = 0;
        }
      }

      // Spin-lag drives inertial flutter of floating covers & pages
      const lagGoal = clamp(this.angVelY * 0.12, -0.36, 0.36);
      this.spinLag = smoothDamp(this.spinLag, lagGoal, this.spinLagV, 0.14, dt);

      // Smooth floating openness (slightly slower on bloom for weightless grace, crisper on settle)
      const openTime = this.openTarget > this.open ? 0.34 : 0.26;
      this.open = smoothDamp(this.open, this.openTarget, this.openV, openTime, dt);
      if (Math.abs(this.open - this.openTarget) < 0.0005 && Math.abs(this.openV.v) < 0.001) this.open = this.openTarget;

      // Drag lift + zoom damping
      this.dragLift = smoothDamp(this.dragLift, this.dragging ? 1 : 0, this.dragLiftV, 0.15, dt);
      this.zoom = smoothDamp(this.zoom, this.zoomTarget, this.zoomV, 0.14, dt);

      // Hover micro-parallax tilt (mouse only, relaxes to 0 while dragging)
      const htx = this.dragging ? 0 : -this.hoverY * 0.085;
      const hty = this.dragging ? 0 : this.hoverX * 0.11;
      this.hoverTiltX = smoothDamp(this.hoverTiltX, htx, this.hoverVX, 0.16, dt);
      this.hoverTiltY = smoothDamp(this.hoverTiltY, hty, this.hoverVY, 0.16, dt);

      // Weightless organic levitation bob + subtle sway
      const bobY = (0.32 * Math.sin(t * 1.12) + 0.09 * Math.sin(t * 2.28 + 0.7) + 0.55 * this.dragLift) * center.scale;
      const swayX = 0.018 * Math.sin(t * 0.82 + 0.4);
      const swayZ = 0.014 * Math.cos(t * 0.68);

      this.root.position.set(center.pos.x, center.pos.y + bobY, center.pos.z + 0.6 * this.dragLift);
      _qHover.setFromEuler(_e.set(this.hoverTiltX + swayX, this.hoverTiltY, swayZ, 'YXZ'));
      this.root.quaternion.copy(_qHover).multiply(this.orbitQuat).normalize();
      this.root.scale.setScalar(center.scale * this.zoom);
      this.shadowMat.uniforms.strength.value = 1;
    }

    this.updateArticulation(t);
    this.placeShadow(center, this.root.position.y - center.pos.y);
    return true; // continuous weightless levitation & breathing
  }

  placeShadow(center, liftY) {
    const { d, app } = this;
    const s = center.scale * this.zoom;
    const baseW = d.closedW * s * (1.28 + 0.85 * this.open);
    const baseD = Math.max(d.closedW * 0.82, d.T * 2.8) * s * (1.1 + 0.42 * this.open);
    const y = center.pos.y - (d.Hc * 0.5 * s + 2.4 * center.scale);
    // slight horizontal shift opposite key window light
    const lightShift = 0.9 * center.scale;
    this.shadowMesh.position.set(center.pos.x + lightShift, y, center.pos.z - 0.5);
    this.shadowMesh.scale.set(baseW * (1 + liftY * 0.08), baseD * (1 + liftY * 0.08), 1);
    const isDark = app.theme === 'dark' || app.palette.night;
    this.shadowMat.uniforms.darkness.value = (isDark ? 0.14 : 0.28) * clamp(1 - liftY * 0.12, 0.72, 1.08);
  }

  resize() {
    if (!this.active) return;
    this.app.invalidate();
  }

  // ------------------------------------------------------------------ pointer, pinch, wheel & keyboard input
  hitBook(clientX, clientY) {
    if (!this.rig) return false;
    this.raycaster.setFromCamera(this.app.ndc(clientX, clientY), this.app.camera);
    return this.raycaster.intersectObjects(this.rig.pickables, false).length > 0;
  }

  pointerDown(e) {
    if (!this.active || this.phase === 'exiting') return;
    const now = performance.now();
    this.pointers.set(e.pointerId, {
      id: e.pointerId,
      x0: e.clientX,
      y0: e.clientY,
      lx: e.clientX,
      ly: e.clientY,
      lt: now,
      moved: false,
      type: e.pointerType,
    });
    this.snapping = false;

    if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      this.dragging = false;
      this.pinch = { d0: Math.max(10, Math.hypot(a.lx - b.lx, a.ly - b.ly)), z0: this.zoomTarget };
      return;
    }
    if (this.pointers.size === 1) {
      this.dragging = true;
      this.angVelX = this.angVelY = 0;
      this.app.canvas.style.cursor = 'grabbing';
    }
  }

  pointerMove(e) {
    if (!this.active) return;
    // Hover parallax when moving mouse without buttons
    if (e.pointerType === 'mouse' && !this.pointers.size) {
      this.hoverX = clamp((e.clientX / Math.max(1, this.app.width)) * 2 - 1, -1, 1);
      this.hoverY = clamp((e.clientY / Math.max(1, this.app.height)) * 2 - 1, -1, 1);
      this.app.canvas.style.cursor = this.hitBook(e.clientX, e.clientY) ? 'grab' : 'default';
      return;
    }

    const p = this.pointers.get(e.pointerId);
    if (!p) return;
    const now = performance.now();
    const dt = Math.max(0.004, (now - p.lt) / 1000);
    const dx = e.clientX - p.lx;
    const dy = e.clientY - p.ly;
    p.lx = e.clientX;
    p.ly = e.clientY;
    p.lt = now;
    if (Math.hypot(e.clientX - p.x0, e.clientY - p.y0) > 6) p.moved = true;

    if (this.pinch && this.pointers.size >= 2) {
      const [a, b] = [...this.pointers.values()];
      const dist = Math.max(10, Math.hypot(a.lx - b.lx, a.ly - b.ly));
      this.zoomTarget = clamp((this.pinch.z0 * dist) / this.pinch.d0, 0.75, 2.2);
      return;
    }

    if (this.dragging && this.pointers.size === 1) {
      // Scale angular sensitivity cleanly to viewport size (~210° across shorter dimension)
      const sens = 3.6 / Math.max(320, Math.min(this.app.width, this.app.height));
      const dYaw = dx * sens;
      const dPitch = dy * sens;
      _qYaw.setFromAxisAngle(AXIS_Y, dYaw);
      _qPitch.setFromAxisAngle(AXIS_X, dPitch);
      this.orbitQuat.premultiply(_qYaw).premultiply(_qPitch).normalize();
      this.angVelY = lerp(this.angVelY, clamp(dYaw / dt, -14, 14), 0.55);
      this.angVelX = lerp(this.angVelX, clamp(dPitch / dt, -14, 14), 0.55);
    }
  }

  pointerUp(e) {
    const p = this.pointers.get(e.pointerId);
    if (!p) return;
    const now = performance.now();
    const wasMoved = p.moved;
    const still = now - p.lt > 80;
    this.pointers.delete(e.pointerId);

    if (this.pointers.size < 2) this.pinch = null;
    if (this.pointers.size === 0) {
      this.dragging = false;
      if (still) this.angVelX = this.angVelY = 0;
      this.app.canvas.style.cursor = e.pointerType === 'mouse' && this.hitBook(e.clientX, e.clientY) ? 'grab' : 'default';
    }

    if (e.type === 'pointercancel' || wasMoved) return;

    // Double-tap / double-click on the book opens straight into the 3D Reader
    const dt = now - this.lastTap.t;
    const dist = Math.hypot(e.clientX - this.lastTap.x, e.clientY - this.lastTap.y);
    if (dt < 360 && dist < 36 && this.hitBook(e.clientX, e.clientY)) {
      this.lastTap.t = 0;
      this.openToRead();
      return;
    }
    this.lastTap = { t: now, x: e.clientX, y: e.clientY };
  }

  wheel(e) {
    if (!this.active) return;
    const scale = e.deltaMode === 1 ? 30 : e.deltaMode === 2 ? 600 : 1;
    // Shift+wheel (or strong horizontal wheel) smoothly fans open/closes the floating covers & pages;
    // regular vertical wheel zooms in/out cleanly!
    if (e.shiftKey || (Math.abs(e.deltaX) > Math.abs(e.deltaY) * 1.4 && Math.abs(e.deltaX) > 2)) {
      const d = (e.shiftKey ? e.deltaY || e.deltaX : e.deltaX) * scale;
      this.setOpenTarget(this.openTarget + d * 0.0018);
      return;
    }
    const d = e.deltaY * scale;
    this.zoomTarget = clamp(this.zoomTarget * Math.exp(-d * 0.0014), 0.75, 2.2);
  }

  key(e) {
    if (!this.active) return false;
    switch (e.key) {
      case 'Escape':
        this.exit();
        return true;
      case 'Enter':
        this.openToRead();
        return true;
      case ' ':
        this.toggleFloat();
        return true;
      case 'ArrowRight':
        this.snapping = false;
        this.angVelY = 3.2;
        return true;
      case 'ArrowLeft':
        this.snapping = false;
        this.angVelY = -3.2;
        return true;
      case 'ArrowUp':
        this.snapping = false;
        this.angVelX = -2.4;
        return true;
      case 'ArrowDown':
        this.snapping = false;
        this.angVelX = 2.4;
        return true;
      case 'r':
      case 'R':
        this.resetView();
        return true;
      case '+':
      case '=':
        this.zoomTarget = clamp(this.zoomTarget * 1.15, 0.75, 2.2);
        return true;
      case '-':
        this.zoomTarget = clamp(this.zoomTarget / 1.15, 0.75, 2.2);
        return true;
      case '0':
        this.zoomTarget = 1;
        return true;
      case 'd':
        this.app.ui.openDetails(this.meta);
        return true;
      default:
        return false;
    }
  }
}
