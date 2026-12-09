// [upstream-esp] Tela de Novidades e modelos 3D das especialidades: marca Bio Leitura no texto
// visivel, mascote do projeto original fora, creditos dos modelos e das fotos mantidos.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const TELAS = [
  "src/lib/novidades.ts",
  "src/components/Novidades.tsx",
  "src/components/novidades/NovidadesTela.tsx",
  "src/components/novidades/NovidadesPortao.tsx",
  "src/components/novidades/Vitrine3D.tsx",
];

test("novidades: sem a marca antiga nem o mascote do original", () => {
  for (const f of TELAS) {
    const src = fs.readFileSync(f, "utf8");
    assert.doesNotMatch(src, /\bPulso\b/, `${f} mostra "Pulso"`);
    assert.ok(!src.includes("pulsinho.png"), `${f} usa o mascote do original`);
  }
  assert.match(fs.readFileSync("src/lib/novidades.ts", "utf8"), /A Bio Leitura ficou especialista/);
});

test("novidades e especialidades: fotos, modelos 3D e creditos no public", () => {
  for (const f of ["dentista.webp", "cardiologista.webp", "fisioterapeuta.webp"]) assert.ok(fs.existsSync(`public/novidades/${f}`), f);
  for (const f of ["coracao.glb", "boca.glb", "vasos.glb", "corpo.glb"]) assert.ok(fs.existsSync(`public/anatomia/${f}`), f);
  const anatomia = fs.readFileSync("public/anatomia/CREDITOS.md", "utf8");
  assert.match(anatomia, /BodyParts3D/);
  assert.match(anatomia, /CC BY-SA 2\.1 Japan/);
  assert.match(anatomia, /Kervyn/);
  assert.match(fs.readFileSync("public/novidades/CREDITOS.md", "utf8"), /Pexels/);
});

test("especialidades: o 3D so baixa quando o painel aparece (import dinamico)", () => {
  const estatico = /^import[^;]*from\s+"\.\/(Heart3D|Mouth3D|VascularBody3D)"/m;
  for (const f of ["CardioPanel.tsx", "OdontogramaPanel.tsx", "EvolucaoEspecialidade.tsx"]) {
    assert.doesNotMatch(fs.readFileSync(`src/components/especialidades/${f}`, "utf8"), estatico, f);
  }
  const drawer = fs.readFileSync("src/components/PatientDrawer360.tsx", "utf8");
  assert.doesNotMatch(drawer, /from "\.\/especialidades\/(CardioPanel|OdontogramaPanel|FisioPanel|Heart3D|Mouth3D|VascularBody3D)"/);
  assert.doesNotMatch(fs.readFileSync("src/App.tsx", "utf8"), /from "\.\/components\/novidades\/NovidadesTela"/);
});
