// Frente PRONT (porte do projeto original): certificado A1 por pessoa e clinica (chave cifrada
// pelo cofre), selo SHA-256 e assinatura digital de documento clinico, conferencia publica sem
// dado do paciente, adulteracao detectada e revogacao que preserva o que ja foi assinado.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { subirApp, SENHA } from "./helpers/plataforma.mjs";
import { certificadoAutoassinado } from "./helpers/certificado.mjs";
import { decryptSecret } from "../server/secrets.mjs";

let S;
const CLI = "cli_pront_doc";
let dono;
let med;
let rec;
let paciente;
let nota;
const CONTEUDO = "CONTEUDO_SIGILOSO_da_evolucao";
const A1 = certificadoAutoassinado({ subjectCn: "Dr. Rafael Teste:12345678900", issuerCn: "AC Teste Local" });

async function adm(quem, metodo, url, body) {
  return S.http(metodo, url, { cookie: quem.cookie, headers: { "X-Clinic-Id": CLI }, body });
}
const pub = (code) => S.http("GET", `/api/public/verify-document/${encodeURIComponent(code)}`);

before(async () => {
  S = await subirApp("pront-doc");
  const donoId = await S.criarUsuario("dono@pront-doc.test", { nome: "Dona Clinica" });
  await S.criarClinicaComDono(CLI, donoId);
  dono = { id: donoId, cookie: await S.login("dono@pront-doc.test") };
  const m = await adm(dono, "POST", "/api/admin/acessos", { name: "Dr. Rafael", email: "med@pront-doc.test", password: SENHA, accesses: ["profissional"], professionalId: "new", cboCode: "2251-25" });
  assert.equal(m.status, 201, JSON.stringify(m.json));
  med = { id: m.json.id, professionalId: m.json.professionalId, cookie: await S.login("med@pront-doc.test") };
  const r = await adm(dono, "POST", "/api/admin/acessos", { name: "Rita", email: "rec@pront-doc.test", password: SENHA, accesses: ["recepcao"] });
  assert.equal(r.status, 201);
  rec = { cookie: await S.login("rec@pront-doc.test") };
  const p = await adm(dono, "POST", "/api/admin/patients", { name: "Paciente Sigiloso", phone: "11990004444", cpf: "52998224725" });
  paciente = p.json.patient.id;
  const n = await adm(med, "POST", `/api/admin/patients/${paciente}/notes`, { subjective: CONTEUDO, plan: "Dipirona 500 mg VO" });
  assert.equal(n.status, 201);
  nota = n.json.note.id;
});

after(async () => {
  await S?.fechar();
});

const docs = (noteId = nota) => `/api/admin/patients/${paciente}/notes/${noteId}/documents`;

test("selo sem certificado: SHA-256, codigo BL- e conferencia publica sem dado do paciente", async () => {
  const s = await adm(med, "POST", docs(), { kind: "receita" });
  assert.equal(s.status, 201, JSON.stringify(s.json));
  assert.match(s.json.document.verifyCode, /^BL-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
  assert.equal(s.json.document.sha256.length, 64);
  assert.equal(s.json.document.icpStatus, "pendente_icp_brasil");
  assert.equal(s.json.document.cryptoSigned, false);
  const v = await pub(s.json.document.verifyCode);
  assert.equal(v.status, 200);
  assert.equal(v.json.valid, true);
  assert.equal(v.json.kind, "receita");
  const texto = JSON.stringify(v.json);
  assert.equal(v.json.clinicId, undefined);
  for (const proibido of ["Paciente Sigiloso", "52998224725", CONTEUDO, paciente, nota, "canonical_payload", "canonicalPayload", "Dipirona", "clinic_id"]) {
    assert.ok(!texto.includes(proibido), `a conferencia publica vazou ${proibido}`);
  }
  assert.equal(v.headers.get("cache-control"), "no-store");
});

test("certificado A1: par errado, vencido e sem PEM sao recusados", async () => {
  const outro = certificadoAutoassinado({ subjectCn: "Outro" });
  const par = await adm(med, "POST", "/api/admin/certificates/mine", { certPem: A1.certPem, keyPem: outro.keyPem });
  assert.equal(par.status, 400);
  assert.equal(par.json.code, "CERT_KEY_MISMATCH");
  const vencido = certificadoAutoassinado({ validoDesde: new Date(Date.now() - 400 * 86400_000), validoAte: new Date(Date.now() - 86400_000) });
  const v = await adm(med, "POST", "/api/admin/certificates/mine", vencido);
  assert.equal(v.status, 400);
  assert.equal(v.json.code, "CERT_EXPIRED");
  const sem = await adm(med, "POST", "/api/admin/certificates/mine", { certPem: "nada", keyPem: A1.keyPem });
  assert.equal(sem.json.code, "INVALID_CERT_PEM");
  assert.equal((await S.db.one("SELECT COUNT(*)::int AS n FROM user_certificates")).n, 0);
});

test("instala o A1: chave so cifrada (v2 da clinica), nunca na resposta; um ativo por vez", async () => {
  const i = await adm(med, "POST", "/api/admin/certificates/mine", { ...A1, label: "e-CPF Teste" });
  assert.equal(i.status, 201, JSON.stringify(i.json));
  assert.equal(i.json.certificate.isIcpBrasil, false);
  assert.equal(i.json.certificate.signatureAlg, "RSA-SHA256");
  assert.equal(i.json.certificate.active, true);
  assert.ok(!JSON.stringify(i.json).includes("PRIVATE KEY"));
  const linha = await S.db.one("SELECT key_pem_enc FROM user_certificates WHERE id = ?", [i.json.certificate.id]);
  assert.match(linha.key_pem_enc, new RegExp(`^v2:${CLI}:`));
  assert.ok(!linha.key_pem_enc.includes("PRIVATE KEY"));
  assert.match(decryptSecret(linha.key_pem_enc, { clinicId: CLI }), /BEGIN PRIVATE KEY/);
  assert.equal(decryptSecret(linha.key_pem_enc, { clinicId: "outra_clinica" }), "", "o cifrado nao abre como segredo de outra clinica");
  const mine = await adm(med, "GET", "/api/admin/certificates/mine");
  assert.equal(mine.status, 200);
  assert.equal(mine.json.active.id, i.json.certificate.id);
  assert.ok(mine.json.providers.some((p) => p.id === "a1_pem"));
  assert.ok(!JSON.stringify(mine.json).includes("PRIVATE KEY") && !JSON.stringify(mine.json).includes("v2:"));
  // Segunda instalacao: a anterior sai do ar.
  const i2 = await adm(med, "POST", "/api/admin/certificates/mine", A1);
  assert.equal(i2.status, 201);
  const ativos = await S.db.all("SELECT id FROM user_certificates WHERE user_id = ? AND active = 1", [med.id]);
  assert.deepEqual(ativos.map((a) => a.id), [i2.json.certificate.id]);
  // Outra pessoa nao ve nem revoga o certificado dela.
  assert.equal((await adm(dono, "GET", "/api/admin/certificates/mine")).json.certificates.length, 0);
  assert.equal((await adm(dono, "DELETE", `/api/admin/certificates/mine/${i2.json.certificate.id}`)).status, 404);
  // Recepcao nao chega aos certificados.
  assert.equal((await adm(rec, "GET", "/api/admin/certificates/mine")).status, 403);
});

test("documento assinado pelo autor: verificado ao vivo e na conferencia publica; adulteracao invalida", async () => {
  const d = await adm(med, "POST", docs(), { kind: "atestado" });
  assert.equal(d.status, 201, JSON.stringify(d.json));
  const doc = d.json.document;
  assert.equal(doc.cryptoSigned, true);
  assert.equal(doc.cryptoVerified, true);
  assert.equal(doc.icpStatus, "assinado_a1_cadeia_nao_validada");
  assert.equal(doc.signatureAlg, "RSA-SHA256");
  assert.equal(doc.pdfSignature, "not_pades");
  assert.match(doc.notice, /cadeia do certificado nao validada/i);
  const lista = await adm(med, "GET", docs());
  assert.equal(lista.status, 200);
  assert.ok(lista.json.documents.some((x) => x.verifyCode === doc.verifyCode && x.cryptoVerified));
  const v = await pub(doc.verifyCode);
  assert.equal(v.json.valid, true);
  assert.equal(v.json.cryptoVerified, true);
  assert.equal(v.json.signerName, "Dr. Rafael");
  assert.ok(!JSON.stringify(v.json).includes("Paciente Sigiloso") && !JSON.stringify(v.json).includes(CONTEUDO));
  assert.equal(v.json.certificate.fingerprint256, undefined, "a conferencia publica nao precisa da impressao digital");
  await S.db.run("UPDATE clinical_documents SET canonical_payload = canonical_payload || ' ' WHERE verify_code = ?", [doc.verifyCode]);
  const t = await pub(doc.verifyCode);
  assert.equal(t.json.valid, false);
  assert.equal(t.json.cryptoVerified, false);
  assert.match(t.json.notice, /falhou|alterado/i);
  const trilha = await S.db.one("SELECT meta_json FROM audit_log WHERE action = 'clinical_document.signed' ORDER BY created_at DESC LIMIT 1");
  assert.equal(JSON.parse(trilha.meta_json).verifyCode, doc.verifyCode);
});

test("quem nao e o autor so sela (nunca assina pelo outro); rascunho nao vira documento", async () => {
  const outroA1 = certificadoAutoassinado({ subjectCn: "Dona Clinica" });
  assert.equal((await adm(dono, "POST", "/api/admin/certificates/mine", outroA1)).status, 201);
  const d = await adm(dono, "POST", docs(), { kind: "relatorio" });
  assert.equal(d.status, 201);
  assert.equal(d.json.document.cryptoSigned, false);
  assert.equal(d.json.document.signatureSkipped, "NOT_AUTHOR");
  assert.equal(d.json.document.signerName, "Dr. Rafael");
  const rasc = await adm(med, "POST", `/api/admin/patients/${paciente}/notes`, { status: "draft", subjective: "Rascunho" });
  const r = await adm(med, "POST", docs(rasc.json.note.id), { kind: "receita" });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, "NOTE_NOT_FINALIZED");
});

test("revogar o A1 desativa sem apagar: o documento ja assinado continua valido; depois disso so sela", async () => {
  const d = await adm(med, "POST", docs(), { kind: "guia" });
  assert.equal(d.json.document.cryptoSigned, true);
  const ativo = (await adm(med, "GET", "/api/admin/certificates/mine")).json.active;
  const rev = await adm(med, "DELETE", `/api/admin/certificates/mine/${ativo.id}`);
  assert.equal(rev.status, 200);
  const v = await pub(d.json.document.verifyCode);
  assert.equal(v.json.valid, true);
  assert.equal(v.json.cryptoVerified, true);
  const depois = await adm(med, "POST", docs(), { kind: "guia" });
  assert.equal(depois.json.document.cryptoSigned, false);
});

test("conferencia publica: codigo fora do formato, inexistente e curinga dao 404 iguais", async () => {
  const respostas = [];
  for (const c of ["nada", "BL-0000-0000-0000-0000", "%", "BL-%", "' OR '1'='1", "x".repeat(300)]) {
    const r = await pub(c);
    assert.equal(r.status, 404, c);
    respostas.push(JSON.stringify(r.json));
  }
  assert.equal(new Set(respostas).size, 1, "toda negativa e igual");
});
