import React, { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { Activity, Eye, RotateCcw, Trash2, X } from "lucide-react";

export interface HeartMark {
  structureId: string;
  label: string;
  kind: "alteracao" | "obstrucao" | "sobrecarga" | "observacao";
  note: string;
}

export const HEART_STRUCTURE_PT: Record<string, { label: string; group: string; baseColor: number }> = {
  "right-atrium": { label: "Átrio direito", group: "Câmaras", baseColor: 0xb9383e },
  "left-atrium": { label: "Átrio esquerdo", group: "Câmaras", baseColor: 0xc84349 },
  "ventricular-wall": { label: "Parede ventricular (Miocárdio)", group: "Miocárdio", baseColor: 0xa62c34 },
  "right-ventricle": { label: "Ventrículo direito", group: "Câmaras", baseColor: 0x8f2430 },
  "left-ventricle": { label: "Ventrículo esquerdo", group: "Câmaras", baseColor: 0xb52b38 },
  "ascending-aorta": { label: "Aorta ascendente", group: "Grandes vasos", baseColor: 0xd94848 },
  "aortic-arch": { label: "Arco aórtico", group: "Grandes vasos", baseColor: 0xd94848 },
  "pulmonary-trunk": { label: "Tronco pulmonar", group: "Grandes vasos", baseColor: 0x4b6cb7 },
  "superior-vena-cava": { label: "Veia cava superior", group: "Grandes vasos", baseColor: 0x3b5998 },
  "left-coronary": { label: "Artéria coronária esquerda", group: "Coronárias", baseColor: 0xe63946 },
  "right-coronary": { label: "Artéria coronária direita", group: "Coronárias", baseColor: 0xe63946 },
};

const MARK_COLORS: Record<HeartMark["kind"], { hex: number; css: string; label: string }> = {
  alteracao: { hex: 0xf59e0b, css: "#d97706", label: "Alteração / Sopro" },
  obstrucao: { hex: 0xef4444, css: "#dc2626", label: "Obstrução / Estenose" },
  sobrecarga: { hex: 0x8b5cf6, css: "#7c3aed", label: "Sobrecarga / Dilatação" },
  observacao: { hex: 0x0ea5e9, css: "#0284c7", label: "Observação" },
};

export function resolveStructureId(obj: THREE.Object3D | null): string | null {
  let cur: THREE.Object3D | null = obj;
  while (cur) {
    const n = (cur.name || "").trim();
    if (n && HEART_STRUCTURE_PT[n]) return n;
    cur = cur.parent;
  }
  return null;
}

export const Heart3D: React.FC<{
  marks: HeartMark[];
  onChange: (next: HeartMark[]) => void;
}> = ({ marks, onChange }) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoverLabel, setHoverLabel] = useState<string>("");
  const [beating, setBeating] = useState(true);
  const [xray, setXray] = useState(false);

  const beatingRef = useRef(beating);
  beatingRef.current = beating;
  const xrayRef = useRef(xray);
  xrayRef.current = xray;
  const marksRef = useRef(marks);
  marksRef.current = marks;
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;

  const meshesRef = useRef<Map<string, THREE.Mesh[]>>(new Map());
  const resetCamRef = useRef<(() => void) | null>(null);

  const paintMeshes = useMemo(
    () => () => {
      const map = new Map(marksRef.current.map((m) => [m.structureId, m]));
      for (const [id, list] of meshesRef.current.entries()) {
        const meta = HEART_STRUCTURE_PT[id];
        const mark = map.get(id);
        const isSel = selectedRef.current === id;
        const isWall = id === "ventricular-wall";
        for (const mesh of list) {
          const mat = mesh.material as THREE.MeshStandardMaterial;
          if (!mat) continue;
          const colorHex = mark ? MARK_COLORS[mark.kind].hex : meta?.baseColor || 0xb9383e;
          mat.color.setHex(colorHex);
          mat.emissive.setHex(isSel ? 0x3b82f6 : mark ? colorHex : 0x000000);
          mat.emissiveIntensity = isSel ? 0.38 : mark ? 0.22 : 0;
          mat.transparent = isWall && xrayRef.current;
          mat.opacity = isWall && xrayRef.current ? 0.24 : 1;
          mat.depthWrite = !(isWall && xrayRef.current);
          mat.needsUpdate = true;
        }
      }
    },
    [],
  );

  useEffect(() => {
    paintMeshes();
  }, [marks, selectedId, xray, paintMeshes]);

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
    renderer.toneMappingExposure = 1.08;
    host.appendChild(renderer.domElement);

    const pmrem = new THREE.PMREMGenerator(renderer);
    scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.4);
    keyLight.position.set(3, 5, 4);
    scene.add(keyLight);
    scene.add(new THREE.AmbientLight(0xffffff, 0.55));

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.enablePan = true;
    controls.screenSpacePanning = true;
    controls.zoomToCursor = true;
    controls.panSpeed = 1.2;
    controls.minDistance = 0.35;
    controls.maxDistance = 10;

    const pivot = new THREE.Group();
    scene.add(pivot);

    const loader = new GLTFLoader();
    loader.load(
      "/anatomia/coracao.glb",
      (gltf) => {
        if (!alive) return;
        const root = gltf.scene;
        const box = new THREE.Box3().setFromObject(root);
        const center = box.getCenter(new THREE.Vector3());
        const size = box.getSize(new THREE.Vector3());
        const scale = 2.15 / Math.max(size.x, size.y, size.z, 0.001);
        root.scale.setScalar(scale);
        root.position.sub(center.multiplyScalar(scale));

        const byId = new Map<string, THREE.Mesh[]>();
        root.traverse((obj) => {
          if ((obj as THREE.Mesh).isMesh) {
            const mesh = obj as THREE.Mesh;
            const id = resolveStructureId(mesh);
            const mat = new THREE.MeshStandardMaterial({
              color: id ? HEART_STRUCTURE_PT[id].baseColor : 0xb9383e,
              roughness: 0.42,
              metalness: 0.05,
            });
            mesh.material = mat;
            if (id) {
              if (!byId.has(id)) byId.set(id, []);
              byId.get(id)!.push(mesh);
            }
          }
        });
        meshesRef.current = byId;
        pivot.add(root);

        const resetCam = () => {
          camera.position.set(0, 0.05, 3.55);
          controls.target.set(0, -0.02, 0);
          controls.update();
        };
        resetCamRef.current = resetCam;
        resetCam();
        paintMeshes();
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

    const pick = (ev: PointerEvent): string | null => {
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);
      const hits = raycaster.intersectObjects(pivot.children, true);
      for (const hit of hits) {
        const id = resolveStructureId(hit.object);
        if (id && !(id === "ventricular-wall" && xrayRef.current)) return id;
      }
      return null;
    };

    const onPointerDown = (ev: PointerEvent) => {
      downX = ev.clientX;
      downY = ev.clientY;
    };
    const onPointerUp = (ev: PointerEvent) => {
      if (Math.hypot(ev.clientX - downX, ev.clientY - downY) > 6) return;
      const id = pick(ev);
      setSelectedId((prev) => (!id || prev === id ? null : id));
    };
    const onPointerMove = (ev: PointerEvent) => {
      const id = pick(ev);
      setHoverLabel(id ? HEART_STRUCTURE_PT[id].label : "");
      renderer.domElement.style.cursor = id ? "pointer" : "grab";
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

    const clock = new THREE.Clock();
    const tick = () => {
      if (!alive) return;
      raf = requestAnimationFrame(tick);
      if (beatingRef.current) {
        const t = clock.getElapsedTime();
        // Pulso fisiológico suave (~72 bpm)
        const beat = Math.pow(Math.max(0, Math.sin(t * 3.77)), 6) * 0.028;
        pivot.scale.setScalar(1 + beat);
      } else {
        pivot.scale.setScalar(1);
      }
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
  }, [paintMeshes]);

  const activeMark = selectedId ? marks.find((m) => m.structureId === selectedId) : null;

  const upsertMark = (structureId: string, kind: HeartMark["kind"], note: string) => {
    const label = HEART_STRUCTURE_PT[structureId]?.label || structureId;
    const filtered = marks.filter((m) => m.structureId !== structureId);
    onChange([...filtered, { structureId, label, kind, note }]);
  };

  const removeMark = (structureId: string) => {
    onChange(marks.filter((m) => m.structureId !== structureId));
  };

  return (
    <div className="esp-3d-wrap">
      <div className="esp-3d-head">
        <div>
          <strong>Coração 3D Interativo</strong>
          <span className="esp-card-sub">
            {hoverLabel ? `Apontando: ${hoverLabel}` : "Gire, dê zoom e clique em câmaras, valvas ou coronárias para marcar achados."}
          </span>
        </div>
        <div className="esp-chips">
          <button type="button" className={`esp-chip${beating ? " is-on" : ""}`} onClick={() => setBeating((b) => !b)}>
            <Activity size={12} /> {beating ? "Batimento ligado" : "Pausado"}
          </button>
          <button type="button" className={`esp-chip${xray ? " is-on" : ""}`} onClick={() => setXray((x) => !x)}>
            <Eye size={12} /> Ver câmaras internas
          </button>
          <button type="button" className="esp-chip" onClick={() => resetCamRef.current?.()}>
            <RotateCcw size={12} /> Resetar
          </button>
        </div>
      </div>

      <div className="esp-3d-stage" ref={hostRef}>
        {status === "loading" && <div className="esp-3d-overlay">Carregando modelo anatômico 3D do coração...</div>}
        {status === "error" && <div className="esp-3d-overlay">Não foi possível carregar o coração 3D (WebGL indisponível).</div>}
      </div>
      <p className="esp-3d-credit">Coração 3D: BodyParts3D © DBCLS (CC BY-SA 2.1 Japão), via OrganUI</p>

      {selectedId && HEART_STRUCTURE_PT[selectedId] && (
        <div className="odonto-editor">
          <div className="esp-subbox-head">
            <span>{HEART_STRUCTURE_PT[selectedId].label} · {HEART_STRUCTURE_PT[selectedId].group}</span>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              {activeMark && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => removeMark(selectedId)}>
                  <Trash2 size={12} /> Remover marca
                </button>
              )}
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSelectedId(null)} title="Fechar seleção">
                <X size={12} />
              </button>
            </div>
          </div>
          <div className="esp-chips">
            {(Object.keys(MARK_COLORS) as HeartMark["kind"][]).map((k) => (
              <button
                key={k}
                type="button"
                className={`esp-chip${activeMark?.kind === k ? " is-on" : ""}`}
                onClick={() => upsertMark(selectedId, k, activeMark?.note || "")}
              >
                <span className="odonto-dot" style={{ background: MARK_COLORS[k].css }} />
                {MARK_COLORS[k].label}
              </button>
            ))}
          </div>
          <input
            className="input"
            placeholder="Descreva o achado nesta estrutura (ex: estenose 70%, sopro sistólico, hipertrofia...)"
            value={activeMark?.note || ""}
            onChange={(e) => upsertMark(selectedId, activeMark?.kind || "observacao", e.target.value)}
          />
        </div>
      )}

      {marks.length > 0 && (
        <div className="esp-chips">
          {marks.map((m) => (
            <button
              key={m.structureId}
              type="button"
              className="esp-chip"
              onClick={() => setSelectedId(m.structureId)}
            >
              <span className="odonto-dot" style={{ background: MARK_COLORS[m.kind].css }} />
              {m.label}{m.note ? `: ${m.note}` : ` (${MARK_COLORS[m.kind].label})`}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};
