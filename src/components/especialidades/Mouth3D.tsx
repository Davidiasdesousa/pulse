import React, { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { Eye, RotateCcw } from "lucide-react";
import { TOOTH_STATUS_META, type ToothEntry } from "../../lib/especialidades";

/** Mapeamento oficial dos meshes BodyParts3D em boca.glb -> numeração FDI */
export const MESH_TO_FDI: Record<string, string> = {
  "upper-right-central-incisor": "11",
  "upper-right-lateral-incisor": "12",
  "upper-right-canine": "13",
  "upper-right-first-premolar": "14",
  "upper-right-second-premolar": "15",
  "upper-right-first-molar": "16",
  "upper-right-second-molar": "17",
  "upper-left-central-incisor": "21",
  "upper-left-lateral-incisor": "22",
  "upper-left-canine": "23",
  "upper-left-first-premolar": "24",
  "upper-left-second-premolar": "25",
  "upper-left-first-molar": "26",
  "upper-left-second-molar": "27",
  "lower-left-central-incisor": "31",
  "lower-left-lateral-incisor": "32",
  "lower-left-canine": "33",
  "lower-left-first-premolar": "34",
  "lower-left-second-premolar": "35",
  "lower-left-first-molar": "36",
  "lower-left-second-molar": "37",
  "lower-right-central-incisor": "41",
  "lower-right-lateral-incisor": "42",
  "lower-right-canine": "43",
  "lower-right-first-premolar": "44",
  "lower-right-second-premolar": "45",
  "lower-right-first-molar": "46",
  "lower-right-second-molar": "47",
};

export const TISSUE_COLORS: Record<string, number> = {
  "upper-gum": 0xd98a8c,
  "lower-gum": 0xd98a8c,
  "right-maxilla": 0xe6dcc8,
  "left-maxilla": 0xe6dcc8,
  mandible: 0xe6dcc8,
};

const STATUS_HEX: Record<string, number> = {
  higido: 0xf4f0e6,
  carie: 0xdc2626,
  restaurado: 0x2563eb,
  canal: 0xea580c,
  extracao: 0x991b1b,
  implante: 0x7c3aed,
  protese: 0xd97706,
  ausente: 0x94a3b8,
};

function resolveMeshId(obj: THREE.Object3D | null): string | null {
  let cur: THREE.Object3D | null = obj;
  while (cur) {
    const n = (cur.name || "").trim();
    if (n && (MESH_TO_FDI[n] || TISSUE_COLORS[n])) return n;
    cur = cur.parent;
  }
  return null;
}

export const Mouth3D: React.FC<{
  teeth: Record<string, ToothEntry>;
  selectedTooth: string;
  onSelectTooth: (fdi: string) => void;
}> = ({ teeth, selectedTooth, onSelectTooth }) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [hoverTooth, setHoverTooth] = useState<string>("");
  const [hideGums, setHideGums] = useState(false);

  const teethRef = useRef(teeth);
  teethRef.current = teeth;
  const selectedRef = useRef(selectedTooth);
  selectedRef.current = selectedTooth;
  const hideGumsRef = useRef(hideGums);
  hideGumsRef.current = hideGums;
  const onSelectRef = useRef(onSelectTooth);
  onSelectRef.current = onSelectTooth;

  const toothMeshesRef = useRef<Map<string, THREE.Mesh[]>>(new Map());
  const tissueMeshesRef = useRef<THREE.Mesh[]>([]);
  const camSetRef = useRef<((view: "front" | "upper" | "lower") => void) | null>(null);

  const paintTeeth = useMemo(
    () => () => {
      for (const [fdi, list] of toothMeshesRef.current.entries()) {
        const entry = teethRef.current[fdi];
        const st = entry?.status || "higido";
        const isSel = selectedRef.current === fdi;
        const hex = STATUS_HEX[st] ?? 0xf4f0e6;
        for (const mesh of list) {
          const mat = mesh.material as THREE.MeshStandardMaterial;
          if (!mat) continue;
          mat.color.setHex(hex);
          mat.emissive.setHex(isSel ? 0x2563eb : st !== "higido" ? hex : 0x000000);
          mat.emissiveIntensity = isSel ? 0.42 : st !== "higido" ? 0.18 : 0;
          mat.transparent = st === "ausente";
          mat.opacity = st === "ausente" ? 0.18 : 1;
          mat.needsUpdate = true;
        }
      }
      for (const mesh of tissueMeshesRef.current) {
        mesh.visible = !hideGumsRef.current;
      }
    },
    [],
  );

  useEffect(() => {
    paintTeeth();
  }, [teeth, selectedTooth, hideGums, paintTeeth]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let alive = true;
    let raf = 0;

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(34, host.clientWidth / Math.max(host.clientHeight, 1), 0.05, 100);
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(host.clientWidth, host.clientHeight);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.1;
    host.appendChild(renderer.domElement);

    const pmrem = new THREE.PMREMGenerator(renderer);
    scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.35);
    keyLight.position.set(2, 4, 5);
    scene.add(keyLight);
    scene.add(new THREE.AmbientLight(0xffffff, 0.65));

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.enablePan = true;
    controls.screenSpacePanning = true;
    controls.zoomToCursor = true;
    controls.panSpeed = 1.2;
    controls.minDistance = 0.3;
    controls.maxDistance = 10;

    const pivot = new THREE.Group();
    scene.add(pivot);

    const loader = new GLTFLoader();
    loader.load(
      "/anatomia/boca.glb",
      (gltf) => {
        if (!alive) return;
        const root = gltf.scene;
        const box = new THREE.Box3().setFromObject(root);
        const center = box.getCenter(new THREE.Vector3());
        const size = box.getSize(new THREE.Vector3());
        const scale = 2.15 / Math.max(size.x, size.y, size.z, 0.001);
        root.scale.setScalar(scale);
        root.position.sub(center.multiplyScalar(scale));

        const tMap = new Map<string, THREE.Mesh[]>();
        const tissues: THREE.Mesh[] = [];
        root.traverse((obj) => {
          if ((obj as THREE.Mesh).isMesh) {
            const mesh = obj as THREE.Mesh;
            const id = resolveMeshId(mesh);
            const fdi = id ? MESH_TO_FDI[id] : undefined;
            if (fdi) {
              mesh.material = new THREE.MeshStandardMaterial({
                color: 0xf4f0e6,
                roughness: 0.28,
                metalness: 0.04,
              });
              if (!tMap.has(fdi)) tMap.set(fdi, []);
              tMap.get(fdi)!.push(mesh);
            } else {
              const col = (id && TISSUE_COLORS[id]) || 0xd98a8c;
              mesh.material = new THREE.MeshStandardMaterial({
                color: col,
                roughness: 0.62,
                metalness: 0.02,
              });
              tissues.push(mesh);
            }
          }
        });
        toothMeshesRef.current = tMap;
        tissueMeshesRef.current = tissues;
        pivot.add(root);

        const setView = (view: "front" | "upper" | "lower") => {
          if (view === "front") camera.position.set(0, 0.08, 3.05);
          if (view === "upper") camera.position.set(0, -1.9, 1.9);
          if (view === "lower") camera.position.set(0, 1.9, 1.9);
          controls.target.set(0, 0, 0);
          controls.update();
        };
        camSetRef.current = setView;
        setView("front");
        paintTeeth();
        setStatus("ready");
      },
      undefined,
      () => {
        if (alive) setStatus("error");
      },
    );

    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    let downX = 0;
    let downY = 0;

    const pickTooth = (ev: PointerEvent): string | null => {
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);
      const hits = raycaster.intersectObjects(pivot.children, true);
      for (const hit of hits) {
        if (!hit.object.visible) continue;
        const id = resolveMeshId(hit.object);
        if (id && MESH_TO_FDI[id]) return MESH_TO_FDI[id];
      }
      return null;
    };

    const onPointerDown = (ev: PointerEvent) => {
      downX = ev.clientX;
      downY = ev.clientY;
    };
    const onPointerUp = (ev: PointerEvent) => {
      if (Math.hypot(ev.clientX - downX, ev.clientY - downY) > 6) return;
      const fdi = pickTooth(ev);
      onSelectRef.current(fdi || "");
      // O rótulo de cima acompanha o dente clicado (o editor abaixo mostra o mesmo).
      if (fdi) setHoverTooth(`Dente ${fdi} · ${TOOTH_STATUS_META[teethRef.current[fdi]?.status || "higido"].label}`);
    };
    const onPointerMove = (ev: PointerEvent) => {
      const fdi = pickTooth(ev);
      if (fdi) {
        const st = teethRef.current[fdi]?.status || "higido";
        setHoverTooth(`Dente ${fdi} · ${TOOTH_STATUS_META[st].label}`);
      } else {
        setHoverTooth("");
      }
      renderer.domElement.style.cursor = fdi ? "pointer" : "grab";
    };

    renderer.domElement.addEventListener("pointerdown", onPointerDown);
    renderer.domElement.addEventListener("pointerup", onPointerUp);
    renderer.domElement.addEventListener("pointermove", onPointerMove);

    const ro = new ResizeObserver(() => {
      if (!host) return;
      const w = host.clientWidth;
      const h = Math.max(host.clientHeight, 1);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    });
    ro.observe(host);

    const tick = () => {
      if (!alive) return;
      raf = requestAnimationFrame(tick);
      controls.update();
      renderer.render(scene, camera);
    };
    tick();

    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      ro.disconnect();
      renderer.domElement.removeEventListener("pointerdown", onPointerDown);
      renderer.domElement.removeEventListener("pointerup", onPointerUp);
      renderer.domElement.removeEventListener("pointermove", onPointerMove);
      controls.dispose();
      pmrem.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    };
  }, [paintTeeth]);

  return (
    <div className="esp-3d-wrap">
      <div className="esp-3d-head">
        <div>
          <strong>Arcada Dentária 3D</strong>
          <span className="esp-card-sub">
            {hoverTooth || "Gire a arcada e clique direto em qualquer dente 3D para editar sua condição e faces."}
          </span>
        </div>
        <div className="esp-chips">
          <button type="button" className="esp-chip" onClick={() => camSetRef.current?.("front")}>
            Frontal
          </button>
          <button type="button" className="esp-chip" onClick={() => camSetRef.current?.("upper")}>
            Superior
          </button>
          <button type="button" className="esp-chip" onClick={() => camSetRef.current?.("lower")}>
            Inferior
          </button>
          <button type="button" className={`esp-chip${hideGums ? " is-on" : ""}`} onClick={() => setHideGums((v) => !v)}>
            <Eye size={12} /> {hideGums ? "Mostrar gengiva/osso" : "Ver raízes"}
          </button>
          <button type="button" className="esp-chip" onClick={() => camSetRef.current?.("front")}>
            <RotateCcw size={12} /> Resetar
          </button>
        </div>
      </div>

      <div className="esp-3d-stage" ref={hostRef}>
        {status === "loading" && <div className="esp-3d-overlay">Carregando arcada dentária 3D...</div>}
        {status === "error" && <div className="esp-3d-overlay">WebGL indisponível — use o odontograma 2D abaixo.</div>}
      </div>
      <p className="esp-3d-credit">Arcada 3D: BodyParts3D © DBCLS (CC BY-SA 2.1 Japão), via OrganUI</p>
    </div>
  );
};
