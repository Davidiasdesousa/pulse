import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";
import { Bone, Crosshair, Layers, Minus, Plus, RotateCcw, Search, X } from "lucide-react";
import { nomeAnatomico, rotuloAnatomico } from "../lib/anatomia-pt";
import { BODY_MARK_KIND_LABEL, type BodyMark, type BodyMarkHistory } from "./BodyMap";
import "../styles/body3d.css";

/*
 * Corpo 3D do prontuário. Modelo: Écorché (github.com/Charleeh/ecorche),
 * CC BY-SA 4.0, a partir de BodyParts3D (DBCLS, CC BY 4.0) e Z-Anatomy
 * (Gauthier Kervyn, CC BY-SA 4.0). Arquivo em /anatomia/corpo.glb.
 *
 * O médico gira, dá zoom, clica num músculo ou osso, vê o detalhe e a
 * evolução daquela região, tira as camadas para ver por dentro e volta.
 */

type LayerKey = "superficial" | "deep" | "skeleton";
const LAYER_GROUP: Record<LayerKey, string> = {
  superficial: "Superficial muscles",
  deep: "Deep muscles",
  skeleton: "Skeleton",
};
const LAYER_LABEL: Record<LayerKey, string> = {
  superficial: "Músculos de fora",
  deep: "Músculos profundos",
  skeleton: "Ossos",
};

/** Regiões do desenho antigo → peça do corpo 3D, para as marcas antigas aparecerem. */
const LEGACY: Record<string, string> = {
  cabeca: "frontal bone",
  pescoco: "atlas",
  torax: "body of sternum",
  abdome: "linea alba",
  pelve: "sacrum",
  ombro: "acromial part of # deltoid",
  braco: "humerus",
  antebraco: "radius",
  mao: "third metacarpal bone",
  coxa: "femur",
  joelho: "patella",
  perna: "tibia",
  pe: "second metatarsal bone",
};

type Tone = "hot" | "warm" | "info" | "calm";
const TONE_COLOR: Record<Tone, number> = { hot: 0xe5383b, warm: 0xe09a12, info: 0x2f6bff, calm: 0x12a06a };

function toneOf(m: Pick<BodyMark, "kind" | "intensity"> & { pending?: boolean }): Tone {
  if (m.pending) return "info";
  if (m.kind === "dor") return (m.intensity ?? 0) >= 7 ? "hot" : (m.intensity ?? 0) >= 4 ? "warm" : "info";
  if (m.kind === "lesao") return "warm";
  if (m.kind === "procedimento") return "info";
  return "calm";
}

interface PartInfo {
  mesh: THREE.Mesh;
  name: string;
  layer: LayerKey;
  side: string;
  tissue: string;
  center: THREE.Vector3;
  radius: number;
}

/** Código guardado na marca: "Long head of left biceps brachii" → "long_head_of_left_biceps_brachii". */
export const parteSlug = (name: string) => name.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 80);

const semAcento = (t: string) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

/** Palavras do dia a dia que levam à peça certa. */
const APELIDOS: Array<[string, RegExp]> = [
  ["joelho", /patella|knee|popliteus|vastus|rectus femoris/],
  ["ombro", /deltoid|scapula|clavicle|supraspinatus|infraspinatus|teres/],
  ["coluna", /vertebra|sacrum|intervertebral|multifidus|longissimus|iliocostalis/],
  ["lombar", /lumbar|quadratus lumborum|thoracolumbar/],
  ["cervical", /cervical|atlas|axis|splenius|scalenus/],
  ["pescoco", /cervical|sternocleidomastoid|scalenus|splenius|hyoid/],
  ["quadril", /hip bone|gluteus|piriformis|iliacus|psoas|tensor fasciae/],
  ["punho", /scaphoid|lunate|capitate|hamate|pisiform|trapezi|retinaculum|carpi/],
  ["mao", /metacarpal|phalanx of .* (finger|thumb)|pollicis|lumbricals of .* hand|interossei/],
  ["dedo", /phalanx/],
  ["tornozelo", /talus|calcaneus|fibularis|calcaneal tendon/],
  ["pe", /metatarsal|calcaneus|talus|cuneiform|cuboid|navicular|toe|hallucis|of (left|right) foot/],
  ["costas", /latissimus|trapezius|rhomboid|erector|longissimus|iliocostalis|thoracolumbar/],
  ["peito", /pectoralis|sternum|rib|intercostal/],
  ["barriga", /rectus abdominis|oblique|transversus abdominis|linea alba/],
  ["abdome", /rectus abdominis|oblique|transversus abdominis|linea alba/],
  ["costela", /rib|costal/],
  ["cabeca", /frontal|parietal|occipital|temporal|mandible|maxilla|zygomatic/],
  ["mandibula", /mandible|masseter|temporalis|pterygoid/],
  ["coxa", /femur|vastus|rectus femoris|sartorius|adductor|biceps femoris|semitendinosus|semimembranosus|gracilis/],
  ["perna", /tibia|fibula|gastrocnemius|soleus|tibialis|fibularis/],
  ["panturrilha", /gastrocnemius|soleus/],
  ["braco", /humerus|biceps brachii|triceps|brachialis|coracobrachialis/],
  ["antebraco", /radius|ulna|brachioradialis|carpi|pronator|supinator|digitorum superficialis|digitorum profundus/],
  ["gluteo", /gluteus/],
  ["virilha", /adductor|pectineus|gracilis|iliacus|psoas/],
];

const reduceMotion = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

export function webglOk(): boolean {
  try {
    const c = document.createElement("canvas");
    return Boolean(c.getContext("webgl2") || c.getContext("webgl"));
  } catch {
    return false;
  }
}

export default function Body3D({
  marks,
  history = [],
  readOnly = false,
  onToggle,
  onFail,
}: {
  marks: BodyMark[];
  history?: BodyMarkHistory[];
  readOnly?: boolean;
  onToggle?: (region: string, label: string, view: "front" | "back") => void;
  onFail?: () => void;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const pinsRef = useRef<HTMLDivElement | null>(null);
  const api = useRef<{
    parts: Map<string, PartInfo>;
    bySlug: Map<string, string>;
    camera: THREE.PerspectiveCamera;
    controls: OrbitControls;
    groups: Partial<Record<LayerKey, THREE.Object3D>>;
    home: { pos: THREE.Vector3; target: THREE.Vector3 };
    frontSign: number;
    tween: (pos: THREE.Vector3, target: THREE.Vector3) => void;
    paint: () => void;
    kick: () => void;
  } | null>(null);

  const [progress, setProgress] = useState(0);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [hover, setHover] = useState<{ name: string; x: number; y: number } | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [busca, setBusca] = useState("");
  const [buscaIdx, setBuscaIdx] = useState(0);
  const [layers, setLayers] = useState<Record<LayerKey, boolean>>({ superficial: true, deep: true, skeleton: true });

  // Estado que o laço de desenho lê sem recriar a cena.
  const live = useRef({ hover: null as string | null, selected: null as string | null, marks: [] as BodyMark[], regionToName: new Map<string, string>() });

  /** Acha a peça de uma marca (nome do 3D ou região antiga "ombro_d"). */
  const resolve = useCallback((region: string): string | null => {
    const a = api.current;
    if (!a) return null;
    if (a.parts.has(region)) return region;
    const bySlug = a.bySlug.get(region);
    if (bySlug) return bySlug;
    const m = region.match(/^([a-z]+)(?:_([de]))?$/);
    if (!m || !LEGACY[m[1]]) return null;
    const side = m[2] === "d" ? "right" : m[2] === "e" ? "left" : null;
    const key = LEGACY[m[1]].replace("#", side || "");
    for (const p of a.parts.values()) {
      const n = p.name.toLowerCase();
      if (side && p.side !== side) continue;
      if (n === key || n.endsWith(` ${key}`) || n === `${side} ${key}` || n.replace(/\b(left|right) /, "") === key.replace(/\b(left|right) /, "")) return p.name;
    }
    return null;
  }, []);

  // ---------- Cena ----------
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    let raf = 0;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
    } catch {
      setFailed(true);
      onFail?.();
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.toneMapping = THREE.AgXToneMapping;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    host.appendChild(renderer.domElement);
    renderer.domElement.className = "b3-canvas";

    const scene = new THREE.Scene();
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = envTex;
    const key = new THREE.DirectionalLight(0xffffff, 0.9);
    key.position.set(1.5, 3, 2.5);
    scene.add(key);

    const camera = new THREE.PerspectiveCamera(30, 1, 0.01, 100);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.minDistance = 0.18;
    controls.maxDistance = 7;
    controls.zoomSpeed = 1.15;
    controls.rotateSpeed = 0.7;
    controls.screenSpacePanning = true;
    // Zoom vai para onde o mouse (ou os dedos) está apontando, não para o meio do corpo: dá para chegar na cabeça, na mão...
    controls.zoomToCursor = true;

    const size = () => {
      const w = host.clientWidth || 1;
      const h = host.clientHeight || 1;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    };
    size();
    // Só redesenha quando algo muda (girar, zoom, clique, marca): parado, não gasta processador.
    let dirty = 4;
    const kick = () => {
      dirty = Math.max(dirty, 3);
    };
    controls.addEventListener("change", kick);
    const ro = new ResizeObserver(() => {
      size();
      kick();
    });
    ro.observe(host);

    // Animação de câmera (zoom na peça, frente/costas, voltar)
    let anim: { from: THREE.Vector3; to: THREE.Vector3; tFrom: THREE.Vector3; tTo: THREE.Vector3; t0: number; dur: number } | null = null;
    const tween = (pos: THREE.Vector3, target: THREE.Vector3) => {
      if (reduceMotion()) {
        camera.position.copy(pos);
        controls.target.copy(target);
        anim = null;
        return;
      }
      kick();
      anim = { from: camera.position.clone(), to: pos.clone(), tFrom: controls.target.clone(), tTo: target.clone(), t0: performance.now(), dur: 650 };
    };

    const parts = new Map<string, PartInfo>();
    const bySlug = new Map<string, string>();
    const meshes: THREE.Mesh[] = [];
    const groups: Partial<Record<LayerKey, THREE.Object3D>> = {};
    const highlight = new THREE.Color();

    /** Pinta a peça: marcada (cor da marca), selecionada, sob o mouse ou normal. */
    const paint = () => {
      kick();
      const L = live.current;
      const markTone = new Map<string, Tone>();
      for (const m of L.marks) {
        const n = L.regionToName.get(m.region);
        if (n) markTone.set(n, toneOf(m));
      }
      for (const p of parts.values()) {
        const mat = p.mesh.material as THREE.MeshStandardMaterial;
        const tone = markTone.get(p.name);
        if (p.name === L.selected) {
          mat.emissive.setHex(0x2f6bff);
          mat.emissiveIntensity = 0.55;
        } else if (tone) {
          mat.emissive.setHex(TONE_COLOR[tone]);
          mat.emissiveIntensity = 0.5;
        } else if (p.name === L.hover) {
          mat.emissive.setHex(0x8fb0ff);
          mat.emissiveIntensity = 0.35;
        } else {
          mat.emissive.copy(highlight.setHex(0x000000));
          mat.emissiveIntensity = 0;
        }
      }
    };

    const loader = new GLTFLoader();
    loader.setMeshoptDecoder(MeshoptDecoder);
    loader.load(
      "/anatomia/corpo.glb",
      (gltf) => {
        if (disposed) return;
        const root = gltf.scene;
        // Centraliza e põe o corpo com 1,8 de altura.
        const box = new THREE.Box3().setFromObject(root);
        const s = 1.8 / Math.max(1e-6, box.max.y - box.min.y);
        root.scale.multiplyScalar(s);
        root.updateMatrixWorld(true);
        box.setFromObject(root);
        const c = box.getCenter(new THREE.Vector3());
        root.position.sub(c);
        root.updateMatrixWorld(true);
        scene.add(root);

        root.traverse((o) => {
          for (const k of Object.keys(LAYER_GROUP) as LayerKey[]) if (o.name.replace(/_/g, " ") === LAYER_GROUP[k]) groups[k] = o;
          const mesh = o as THREE.Mesh;
          if (!mesh.isMesh) return;
          // Material próprio por peça para poder acender só ela.
          mesh.material = (mesh.material as THREE.Material).clone();
          const node = mesh.userData?.name ? mesh : mesh.parent && mesh.parent.userData?.name ? mesh.parent : mesh;
          const ud = (node.userData || {}) as { name?: string; layer?: string; side?: string; tissue?: string };
          const name = ud.name || node.name || mesh.name;
          const layer: LayerKey = ud.layer === "skeleton" ? "skeleton" : ud.layer === "deep muscles" ? "deep" : "superficial";
          mesh.geometry.computeBoundingSphere();
          const sphere = mesh.geometry.boundingSphere!.clone().applyMatrix4(mesh.matrixWorld);
          parts.set(name, { mesh, name, layer, side: ud.side || "midline", tissue: ud.tissue || (layer === "skeleton" ? "bone" : "muscle"), center: sphere.center, radius: sphere.radius });
          mesh.userData.partName = name;
          bySlug.set(parteSlug(name), name);
          meshes.push(mesh);
        });

        // Onde é a frente: o esterno fica à frente da coluna.
        const sterno = parts.get("Body of sternum")?.center;
        const vert = parts.get("Fifth thoracic vertebra")?.center;
        const frontSign = sterno && vert ? Math.sign(sterno.z - vert.z) || 1 : 1;
        const target = new THREE.Vector3(0, -0.04, 0);
        const dist = 0.9 / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * 1.3;
        const home = { pos: new THREE.Vector3(0, 0.05, frontSign * dist), target };
        camera.position.copy(home.pos);
        controls.target.copy(target);
        controls.update();

        api.current = { parts, bySlug, camera, controls, groups, home, frontSign, tween, paint, kick };
        kick();
        setReady(true);
      },
      (ev) => {
        if (ev.total) setProgress(Math.round((ev.loaded / ev.total) * 100));
      },
      () => {
        if (disposed) return;
        setFailed(true);
        onFail?.();
      },
    );

    // ---------- Mouse: passar por cima, clicar (sem arrastar) ----------
    const ray = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    const pick = (ev: PointerEvent): string | null => {
      const r = renderer.domElement.getBoundingClientRect();
      ndc.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
      ray.setFromCamera(ndc, camera);
      const hit = ray.intersectObjects(meshes.filter((m) => m.visible && isShown(m)), false)[0];
      return hit ? (hit.object.userData.partName as string) : null;
    };
    const isShown = (o: THREE.Object3D) => {
      let p: THREE.Object3D | null = o;
      while (p) {
        if (!p.visible) return false;
        p = p.parent;
      }
      return true;
    };
    let down: { x: number; y: number } | null = null;
    let lastMove = 0;
    const onMove = (ev: PointerEvent) => {
      const now = performance.now();
      if (now - lastMove < 40 || down) return;
      lastMove = now;
      const name = pick(ev);
      if (name !== live.current.hover) {
        live.current.hover = name;
        paint();
      }
      const r = host.getBoundingClientRect();
      setHover(name ? { name, x: ev.clientX - r.left, y: ev.clientY - r.top } : null);
      renderer.domElement.style.cursor = name ? "pointer" : "grab";
    };
    const onDown = (ev: PointerEvent) => {
      down = { x: ev.clientX, y: ev.clientY };
    };
    const onUp = (ev: PointerEvent) => {
      if (!down) return;
      const moved = Math.hypot(ev.clientX - down.x, ev.clientY - down.y);
      down = null;
      if (moved > 5) return;
      const name = pick(ev);
      setSelected(name);
    };
    // Duplo clique: centraliza a câmera no ponto exato e aproxima (sem marcar a parte).
    const onDbl = (ev: MouseEvent) => {
      const r = renderer.domElement.getBoundingClientRect();
      ndc.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
      ray.setFromCamera(ndc, camera);
      const hit = ray.intersectObjects(meshes.filter((m) => m.visible && isShown(m)), false)[0];
      if (!hit) return;
      const dir = camera.position.clone().sub(controls.target).normalize();
      const dist = Math.max(controls.minDistance * 1.5, Math.min(0.55, camera.position.distanceTo(hit.point) * 0.5));
      tween(hit.point.clone().add(dir.multiplyScalar(dist)), hit.point.clone());
    };
    const onLeave = () => {
      live.current.hover = null;
      setHover(null);
      paint();
    };
    renderer.domElement.addEventListener("pointermove", onMove);
    renderer.domElement.addEventListener("pointerdown", onDown);
    renderer.domElement.addEventListener("pointerup", onUp);
    renderer.domElement.addEventListener("pointerleave", onLeave);
    renderer.domElement.addEventListener("dblclick", onDbl);

    // ---------- Laço de desenho ----------
    const v = new THREE.Vector3();
    const loop = () => {
      raf = requestAnimationFrame(loop);
      if (document.hidden) return;
      if (controls.update()) kick();
      if (anim) kick();
      if (dirty <= 0) return;
      dirty -= 1;
      if (anim) {
        const k = Math.min(1, (performance.now() - anim.t0) / anim.dur);
        const e = 1 - Math.pow(1 - k, 3);
        camera.position.lerpVectors(anim.from, anim.to, e);
        controls.target.lerpVectors(anim.tFrom, anim.tTo, e);
        if (k >= 1) anim = null;
      }
      renderer.render(scene, camera);
      // Marcadores redondos acompanham a peça na tela.
      const pins = pinsRef.current;
      if (pins) {
        const w = host.clientWidth;
        const h = host.clientHeight;
        const camDir = camera.getWorldDirection(new THREE.Vector3());
        for (const el of Array.from(pins.children) as HTMLElement[]) {
          const p = parts.get(el.dataset.part || "");
          if (!p) {
            el.style.display = "none";
            continue;
          }
          v.copy(p.center).project(camera);
          const behind = v.z > 1;
          // Peça do outro lado do corpo fica mais apagada.
          const toPart = p.center.clone().sub(camera.position).normalize();
          const facing = toPart.dot(camDir) > 0;
          el.style.display = behind || !facing ? "none" : "";
          el.style.transform = `translate(${((v.x + 1) / 2) * w}px, ${((1 - v.y) / 2) * h}px) translate(-50%, -50%)`;
          el.style.opacity = isShown(p.mesh) ? "1" : "0.45";
        }
      }
    };
    loop();

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      renderer.domElement.removeEventListener("pointermove", onMove);
      renderer.domElement.removeEventListener("pointerdown", onDown);
      renderer.domElement.removeEventListener("pointerup", onUp);
      renderer.domElement.removeEventListener("dblclick", onDbl);
      renderer.domElement.removeEventListener("pointerleave", onLeave);
      controls.dispose();
      scene.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.isMesh) {
          m.geometry.dispose();
          (m.material as THREE.Material).dispose();
        }
      });
      envTex.dispose();
      pmrem.dispose();
      renderer.dispose();
      renderer.domElement.remove();
      api.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Marcas → peças (e repinta)
  const regionToName = useMemo(() => {
    const map = new Map<string, string>();
    if (!ready) return map;
    for (const m of [...marks, ...history]) {
      const n = resolve(m.region);
      if (n) map.set(m.region, n);
    }
    return map;
  }, [marks, history, ready, resolve]);

  useEffect(() => {
    live.current.marks = marks;
    live.current.selected = selected;
    live.current.regionToName = regionToName;
    api.current?.paint();
  }, [marks, selected, regionToName]);

  // Camadas
  useEffect(() => {
    const a = api.current;
    if (!a) return;
    for (const k of Object.keys(layers) as LayerKey[]) {
      const g = a.groups[k];
      if (g) g.visible = layers[k];
    }
    a.kick();
  }, [layers, ready]);

  // Clicou numa peça: aproxima nela.
  useEffect(() => {
    const a = api.current;
    if (!a || !selected) return;
    const p = a.parts.get(selected);
    if (!p) return;
    const dir = a.camera.position.clone().sub(a.controls.target).normalize();
    const dist = Math.min(1.6, Math.max(0.32, p.radius * 5.5));
    a.tween(p.center.clone().add(dir.multiplyScalar(dist)), p.center.clone());
  }, [selected]);

  const viewNow = (): "front" | "back" => {
    const a = api.current;
    if (!a) return "front";
    return (a.camera.position.z - a.controls.target.z) * a.frontSign >= 0 ? "front" : "back";
  };

  const zoom = (f: number) => {
    const a = api.current;
    if (!a) return;
    const dir = a.camera.position.clone().sub(a.controls.target);
    const len = THREE.MathUtils.clamp(dir.length() * f, a.controls.minDistance, a.controls.maxDistance);
    a.tween(a.controls.target.clone().add(dir.setLength(len)), a.controls.target.clone());
  };
  const face = (side: "front" | "back") => {
    const a = api.current;
    if (!a) return;
    const pos = a.home.pos.clone();
    if (side === "back") pos.z *= -1;
    a.tween(pos, a.home.target.clone());
  };
  const voltar = () => {
    setSelected(null);
    const a = api.current;
    if (a) a.tween(a.home.pos.clone(), a.home.target.clone());
  };
  const verPorDentro = () => setLayers((l) => (l.superficial ? { ...l, superficial: false } : l.deep ? { ...l, deep: false } : { superficial: true, deep: true, skeleton: true }));

  // Marcas na tela (número = ordem na lista)
  const pins = marks
    .map((m, i) => ({ m, i, part: regionToName.get(m.region) }))
    .filter((x): x is { m: BodyMark; i: number; part: string } => Boolean(x.part));
  const pastPins = history.filter((h) => regionToName.get(h.region) && !marks.some((m) => m.region === h.region));

  const sel = selected ? api.current?.parts.get(selected) : null;
  const selName = sel ? nomeAnatomico(sel.name, sel.side) : null;
  const selHistory = sel ? history.filter((h) => regionToName.get(h.region) === sel.name).sort((a, b) => b.date.localeCompare(a.date)) : [];
  const selMarked = sel ? marks.some((m) => regionToName.get(m.region) === sel.name) : false;
  const hoverLabel = hover ? rotuloAnatomico(hover.name, api.current?.parts.get(hover.name)?.side) : "";

  const achados = useMemo(() => {
    const q = semAcento(busca.trim());
    const a = api.current;
    if (!a || q.length < 2) return [] as Array<{ name: string; rotulo: string }>;
    const words = q.split(/\s+/);
    const out: Array<{ name: string; rotulo: string; score: number }> = [];
    for (const p of a.parts.values()) {
      const rotulo = rotuloAnatomico(p.name, p.side);
      const hay = `${semAcento(rotulo)} ${p.name.toLowerCase()}`;
      let ok = true;
      let score = 0;
      for (const w of words) {
        if (hay.includes(w)) {
          score += semAcento(rotulo).startsWith(w) ? 3 : 2;
          continue;
        }
        const ap = APELIDOS.find(([k]) => k.startsWith(w) || w.startsWith(k));
        if (ap && ap[1].test(p.name.toLowerCase())) {
          score += 1;
          continue;
        }
        ok = false;
        break;
      }
      if (ok) out.push({ name: p.name, rotulo, score: score + (p.layer === "superficial" ? 0.5 : p.layer === "skeleton" ? 0.3 : 0) });
    }
    return out.sort((x, y) => y.score - x.score || x.rotulo.localeCompare(y.rotulo, "pt-BR")).slice(0, 8);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busca, ready]);

  const escolher = (name: string) => {
    const a = api.current;
    const p = a?.parts.get(name);
    if (p) setLayers((l) => (p.layer === "skeleton" ? { superficial: false, deep: false, skeleton: true } : p.layer === "deep" ? { ...l, superficial: false, deep: true } : { ...l, superficial: true }));
    setSelected(name);
    setBusca("");
    setBuscaIdx(0);
  };

  if (failed) {
    return (
      <div className="b3 is-failed">
        <p>Não deu para abrir o corpo 3D neste computador. Use o desenho.</p>
      </div>
    );
  }

  return (
    <div className="b3">
      <div ref={hostRef} className="b3-host" />

      {!ready && (
        <div className="b3-loading" role="status">
          <span className="b3-spinner" aria-hidden="true" />
          Abrindo o corpo 3D… {progress > 0 ? `${progress}%` : ""}
        </div>
      )}

      <div ref={pinsRef} className="b3-pins" aria-hidden={!ready}>
        {pins.map(({ m, i, part }) => (
          <button
            key={`${m.region}-${i}`}
            type="button"
            data-part={part}
            className={`b3-pin t-${toneOf(m)}`}
            onClick={() => setSelected(part)}
            title={m.label}
          >
            {i + 1}
          </button>
        ))}
        {pastPins.map((h, i) => (
          <button key={`h-${h.region}-${i}`} type="button" data-part={regionToName.get(h.region)} className="b3-pin is-past" onClick={() => setSelected(regionToName.get(h.region) || null)} title={`${h.label} (consulta anterior)`}>
            <span />
          </button>
        ))}
      </div>

      {hover && !sel && (
        <div className="b3-tip" style={{ transform: `translate(${hover.x + 14}px, ${hover.y + 10}px)` }}>
          {hoverLabel}
        </div>
      )}

      {ready && (
        <>
          <div className="b3-zoom" role="group" aria-label="Zoom">
            <button type="button" onClick={() => zoom(0.75)} aria-label="Aproximar">
              <Plus size={18} />
            </button>
            <button type="button" onClick={() => zoom(1.35)} aria-label="Afastar">
              <Minus size={18} />
            </button>
            <button type="button" onClick={voltar} aria-label="Voltar ao corpo inteiro" title="Voltar ao corpo inteiro">
              <RotateCcw size={16} />
            </button>
          </div>

          <div className="b3-top">
            <div className="b3-find">
              <Search size={15} aria-hidden="true" />
              <input
                type="search"
                value={busca}
                placeholder="Procurar músculo ou osso"
                aria-label="Procurar músculo ou osso"
                role="combobox"
                aria-expanded={achados.length > 0}
                aria-controls="b3-find-list"
                aria-activedescendant={achados.length ? `b3-opt-${buscaIdx}` : undefined}
                onChange={(e) => {
                  setBusca(e.target.value);
                  setBuscaIdx(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setBuscaIdx((i) => Math.min(i + 1, Math.max(0, achados.length - 1)));
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setBuscaIdx((i) => Math.max(0, i - 1));
                  } else if (e.key === "Enter") {
                    e.preventDefault();
                    if (achados[buscaIdx]) escolher(achados[buscaIdx].name);
                  } else if (e.key === "Escape") {
                    setBusca("");
                  }
                }}
              />
              {achados.length > 0 && (
                <ul id="b3-find-list" role="listbox" className="b3-find-list">
                  {achados.map((r, i) => (
                    <li
                      key={r.name}
                      id={`b3-opt-${i}`}
                      role="option"
                      aria-selected={i === buscaIdx}
                      className={i === buscaIdx ? "is-on" : ""}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        escolher(r.name);
                      }}
                      onMouseEnter={() => setBuscaIdx(i)}
                    >
                      {r.rotulo}
                    </li>
                  ))}
                </ul>
              )}
              {busca.trim().length >= 2 && achados.length === 0 && <div className="b3-find-list is-empty">Nada com esse nome.</div>}
            </div>
            <div className="b3-seg" role="group" aria-label="Lado do corpo">
              <button type="button" onClick={() => face("front")}>
                Frente
              </button>
              <button type="button" onClick={() => face("back")}>
                Costas
              </button>
            </div>

          </div>

            <div className="b3-layers b3-layers-dock" role="group" aria-label="Camadas">
            <Layers size={14} aria-hidden="true" />
            {(Object.keys(LAYER_LABEL) as LayerKey[]).map((k) => (
              <button key={k} type="button" aria-pressed={layers[k]} className={layers[k] ? "is-on" : ""} onClick={() => setLayers((l) => ({ ...l, [k]: !l[k] }))}>
                {LAYER_LABEL[k]}
              </button>
            ))}
          </div>

          <p className="b3-hint">Arraste para girar · role para dar zoom onde está o mouse · duplo clique centraliza · clique numa parte</p>
        </>
      )}

      {sel && selName && (
        <aside className="b3-card" aria-label="Parte escolhida">
          <div className="b3-card-head">
            <span className={`b3-card-ico ${sel.layer === "skeleton" ? "is-bone" : ""}`} aria-hidden="true">
              {sel.layer === "skeleton" ? <Bone size={18} /> : <Crosshair size={18} />}
            </span>
            <button type="button" className="b3-x" onClick={voltar} aria-label="Fechar e voltar">
              <X size={16} />
            </button>
          </div>
          <h4>{selName.nome}</h4>
          <p className="b3-card-sub">
            {selName.lado ? `Lado ${selName.lado} · ` : ""}
            {sel.layer === "skeleton" ? (sel.tissue === "cartilage" ? "Cartilagem" : sel.tissue === "tooth" ? "Dente" : "Osso") : sel.layer === "deep" ? "Músculo profundo" : "Músculo"}
          </p>
          <p className="b3-latim">{selName.latim}</p>

          <div className="b3-evo">
            <strong>Evolução aqui</strong>
            {selHistory.length === 0 && !selMarked ? (
              <span className="b3-none">Nada registrado nesta parte.</span>
            ) : (
              <ol>
                {marks
                  .filter((m) => regionToName.get(m.region) === sel.name)
                  .map((m, i) => (
                    <li key={`n${i}`} className={`t-${toneOf(m)}`}>
                      <b>Hoje</b> {m.pending ? "marcado · diga o que é embaixo" : m.kind === "dor" && m.intensity !== null ? `dor ${m.intensity}/10` : BODY_MARK_KIND_LABEL[m.kind].toLowerCase()}
                    </li>
                  ))}
                {selHistory.map((h, i) => (
                  <li key={i} className={`t-${toneOf(h)}`}>
                    <b>{new Date(h.date).toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", year: "2-digit" })}</b>{" "}
                    {h.kind === "dor" && h.intensity !== null ? `dor ${h.intensity}/10` : BODY_MARK_KIND_LABEL[h.kind].toLowerCase()}
                    {h.note ? ` · ${h.note}` : ""}
                  </li>
                ))}
              </ol>
            )}
          </div>

          <div className="b3-card-actions">
            {!readOnly && onToggle && (
              <button type="button" className={`btn btn-sm ${selMarked ? "btn-secondary" : "btn-primary"}`} onClick={() => onToggle(parteSlug(sel.name), rotuloAnatomico(sel.name, sel.side), viewNow())}>
                {selMarked ? "Tirar a marca" : "Marcar aqui"}
              </button>
            )}
            <button type="button" className="btn btn-ghost btn-sm" onClick={verPorDentro}>
              {layers.superficial ? "Ver por dentro" : layers.deep ? "Ver os ossos" : "Mostrar tudo"}
            </button>
          </div>
        </aside>
      )}

      <p className="b3-credit">
        Corpo 3D: Écorché (CC BY-SA 4.0), a partir de BodyParts3D © DBCLS e Z-Anatomy
      </p>
    </div>
  );
}
