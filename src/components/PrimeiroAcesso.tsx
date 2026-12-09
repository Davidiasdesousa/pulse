import React, { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Check, ExternalLink, Plus, Trash2 } from "lucide-react";
import { api, ApiError, type PrimeiroAcesso as Status } from "../lib/api";
import { adminPathFor, navigate, type AdminSection } from "../lib/router";
import { ClinicIcon, type ClinicTone } from "./ClinicStat";
import type { ClinicIconName } from "../lib/clinic-icons";
import { centavosDe, mascaraCnpj, mascaraCpf, mascaraDinheiro, mascaraTelefone } from "../lib/mascaras";
import { CboPicker } from "./CboPicker"; // [upstream-sus]
import "../styles/primeiro-acesso.css";

type Dia = { enabled: boolean; start: string; end: string; lunchStart: string; lunchEnd: string };
type Horas = Record<number, Dia>;
type Servico = { nome: string; minutos: string; preco: string };
/**
 * Profissional do passo "Quem atende". Com `id`, já está salvo (e `salvo` guarda o que foi gravado).
 * [upstream-sus] `cbo`: profissão pela tabela CBO (obrigatória no cadastro novo; decide a ficha do prontuário).
 */
type Pessoa = { nome: string; funcao: string; cbo?: string; id?: string; salvo?: { nome: string; funcao: string; cbo?: string } };

/** Chave Pix com a máscara do tipo escolhido (o servidor guarda só os dígitos de CPF/CNPJ/celular). */
function mascaraPix(tipo: string, v: string): string {
  if (tipo === "cpf") return mascaraCpf(v);
  if (tipo === "cnpj") return mascaraCnpj(v);
  if (tipo === "telefone") return mascaraTelefone(v);
  return v;
}

const DIAS = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"];
const DIAS_LONGOS = ["Domingo", "Segunda", "Terça", "Quarta", "Quinta", "Sexta", "Sábado"];
const FUNCOES = ["Médico(a)", "Dentista", "Psicólogo(a)", "Nutricionista", "Fisioterapeuta", "Enfermeiro(a)", "Fonoaudiólogo(a)", "Outro"];
const TIPOS_PIX: Array<[string, string]> = [
  ["cnpj", "CNPJ"],
  ["cpf", "CPF"],
  ["email", "E-mail"],
  ["telefone", "Celular"],
  ["aleatoria", "Chave aleatória"],
];

const HORAS_PADRAO: Horas = {
  0: { enabled: false, start: "08:00", end: "12:00", lunchStart: "", lunchEnd: "" },
  1: { enabled: true, start: "08:00", end: "18:00", lunchStart: "12:00", lunchEnd: "13:00" },
  2: { enabled: true, start: "08:00", end: "18:00", lunchStart: "12:00", lunchEnd: "13:00" },
  3: { enabled: true, start: "08:00", end: "18:00", lunchStart: "12:00", lunchEnd: "13:00" },
  4: { enabled: true, start: "08:00", end: "18:00", lunchStart: "12:00", lunchEnd: "13:00" },
  5: { enabled: true, start: "08:00", end: "18:00", lunchStart: "12:00", lunchEnd: "13:00" },
  6: { enabled: false, start: "08:00", end: "12:00", lunchStart: "", lunchEnd: "" },
};

const PASSOS: Array<{ id: string; titulo: string; icone: ClinicIconName; tom: ClinicTone }> = [
  { id: "oi", titulo: "Boas-vindas", icone: "sparkle", tom: "azul" },
  { id: "clinica", titulo: "Clínica", icone: "buildings", tom: "azul" },
  { id: "horario", titulo: "Horário", icone: "clock", tom: "lilas" },
  { id: "equipe", titulo: "Quem atende", icone: "stethoscope", tom: "menta" },
  { id: "servicos", titulo: "Serviços", icone: "listChecks", tom: "ambar" },
  { id: "pagamento", titulo: "Pagamento", icone: "qrCode", tom: "agua" },
  { id: "pronto", titulo: "Pronto", icone: "sealCheck", tom: "menta" },
];

const hora = (t: string) => {
  const [h, m] = t.split(":");
  return m === "00" ? `${Number(h)}h` : `${Number(h)}h${m}`;
};

/** "Seg a sex, 8h às 18h · Sáb, 8h às 12h": junta dias seguidos com o mesmo horário. */
export function rotuloDoHorario(h: Horas): string {
  const grupos: Array<{ de: number; ate: number; faixa: string }> = [];
  for (const d of [1, 2, 3, 4, 5, 6, 0]) {
    if (!h[d]?.enabled) continue;
    const faixa = `${hora(h[d].start)} às ${hora(h[d].end)}`;
    const ult = grupos[grupos.length - 1];
    const seguido = ult && ((ult.ate + 1) % 7 === d) && ult.faixa === faixa;
    if (seguido) ult.ate = d;
    else grupos.push({ de: d, ate: d, faixa });
  }
  if (!grupos.length) return "Horário a combinar";
  return grupos
    .map((g) => `${g.de === g.ate ? DIAS[g.de] : `${DIAS[g.de]} a ${DIAS[g.ate].toLowerCase()}`}, ${g.faixa}`)
    .join(" · ");
}

const centavos = centavosDe;
const erroDe = (e: unknown) => (e instanceof ApiError ? e.message : "Não deu para salvar. Tente de novo.");

/**
 * Primeiro acesso do dono: em 5 passos curtos a clínica fica pronta para receber paciente.
 * Cada passo salva na hora. "Fazer depois" fecha e o assistente volta no próximo login.
 */
export const PrimeiroAcesso: React.FC<{
  status: Status;
  onTrocarClinica: (clinicId: string) => Promise<void>;
  onFechar: (concluiu: boolean) => void;
}> = ({ status, onTrocarClinica, onFechar }) => {
  const criar = status.modo === "criar";
  const c0 = status.clinica;
  const [passo, setPasso] = useState(0);
  const [busy, setBusy] = useState(false);
  const [erro, setErro] = useState("");
  const [slug, setSlug] = useState(c0?.slug || "");
  const [clinica, setClinica] = useState({
    nome: c0?.nome || "",
    especialidade: c0?.especialidade || "",
    whatsapp: mascaraTelefone(c0?.whatsapp || ""),
    cidade: c0?.cidade || "",
    uf: c0?.uf || "",
    endereco: c0?.endereco || "",
  });
  const [criada, setCriada] = useState(!criar);
  const [horas, setHoras] = useState<Horas>(HORAS_PADRAO);
  const meu = criar ? null : status.meuProfissional || null;
  const [euAtendo, setEuAtendo] = useState(true);
  const [minhaFuncao, setMinhaFuncao] = useState(meu?.funcao || "Médico(a)");
  const [registro, setRegistro] = useState(meu?.registro || "");
  const [minhaCbo, setMinhaCbo] = useState(meu?.cboCode || ""); // [upstream-sus]
  const [outros, setOutros] = useState<Pessoa[]>([]);
  const [removidos, setRemovidos] = useState<string[]>([]);
  const [equipeSalva, setEquipeSalva] = useState(false);
  // Serviço de exemplo só quando a clínica ainda não tem nenhum (reabrir não duplica a "Consulta").
  const [servicos, setServicos] = useState<Servico[]>(
    !criar && status.feito?.servicos ? [] : [{ nome: "Consulta", minutos: "30", preco: "" }],
  );
  const [servicosCriados, setServicosCriados] = useState<string[]>([]);
  const [pix, setPix] = useState({ tipo: "cnpj", chave: "", nome: "", cidade: "" });
  const [sinal, setSinal] = useState(false);
  const [valorSinal, setValorSinal] = useState("50");
  const [naClinica, setNaClinica] = useState(true);
  const [resumo, setResumo] = useState({ profissionais: 0, servicos: 0, pix: false });
  const topo = useRef<HTMLDivElement | null>(null);

  // Clínica que já existe: carrega horário e Pix de verdade.
  useEffect(() => {
    if (!criada) return;
    api.growth
      .getStudio()
      .then((r) => {
        const c = (r as { clinic?: Record<string, unknown> }).clinic || {};
        if (c.openingHours && typeof c.openingHours === "object") setHoras(c.openingHours as Horas);
        // Quem já foi salvo volta na lista (com id): continuar de novo não cria outra vez.
        const profs = ((r as { professionals?: Array<Record<string, unknown>> }).professionals || []).filter(
          (p) => p.active !== false && String(p.id) !== meu?.id,
        );
        setOutros((atual) =>
          atual.some((o) => o.id)
            ? atual
            : [
                ...profs.map((p) => {
                  const pessoa = { nome: String(p.name || ""), funcao: String(p.role || "Outro"), cbo: String(p.cboCode || "") };
                  return { ...pessoa, id: String(p.id), salvo: pessoa };
                }),
                ...atual.filter((o) => !o.id),
              ],
        );
        const tipoPix = String(c.pixKeyType || "cnpj");
        setPix((p) => ({
          tipo: tipoPix,
          chave: mascaraPix(tipoPix, String(c.pixKey || "")),
          nome: String(c.pixMerchantName || clinica.nome || "").slice(0, 25),
          cidade: String(c.pixMerchantCity || clinica.cidade || "").slice(0, 15),
        }));
        if (c.slug) setSlug(String(c.slug));
      })
      .catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [criada]);

  useEffect(() => {
    topo.current?.scrollTo({ top: 0, behavior: "smooth" });
    setErro("");
  }, [passo]);

  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === "Escape" && passo < PASSOS.length - 1 && onFechar(false);
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [passo, onFechar]);

  // No modo "criar" o que já existe é da clínica de exemplo: não conta.
  const jaTinha = criar
    ? { profissionais: 0, servicos: 0, pix: false, euAtendo: false }
    : { profissionais: 0, servicos: 0, pix: false, euAtendo: false, ...status.feito };
  const primeiroNome = (status.usuario?.nome || "").trim().split(/\s+/)[0] || "";
  const rotulo = useMemo(() => rotuloDoHorario(horas), [horas]);

  async function salvarPasso(): Promise<boolean> {
    const id = PASSOS[passo].id;
    if (id === "oi" || id === "pronto") return true;

    if (id === "clinica") {
      if (clinica.nome.trim().length < 2) {
        setErro("Escreva o nome da clínica.");
        return false;
      }
      const dados = {
        name: clinica.nome.trim(),
        specialty: clinica.especialidade.trim() || "Clínica",
        whatsapp: clinica.whatsapp.trim(),
        phone: clinica.whatsapp.trim(),
        city: clinica.cidade.trim(),
        state: clinica.uf.trim().toUpperCase().slice(0, 2),
        address: clinica.endereco.trim(),
      };
      if (!criada) {
        const r = (await api.growth.createAgencyClinic({ ...dados, depositRequired: false })) as { clinic?: { id: string; slug: string } };
        if (!r.clinic?.id) throw new Error("A clínica não foi criada.");
        setSlug(r.clinic.slug);
        await onTrocarClinica(r.clinic.id);
        setCriada(true);
      } else {
        await api.growth.updateStudioClinic(dados);
      }
      setPix((p) => ({ ...p, nome: p.nome || dados.name.slice(0, 25), cidade: p.cidade || dados.city.slice(0, 15) }));
      return true;
    }

    if (id === "horario") {
      if (!Object.values(horas).some((d) => d.enabled)) {
        setErro("Marque pelo menos um dia de atendimento.");
        return false;
      }
      await api.growth.updateStudioClinic({ openingHours: horas, openingHoursLabel: rotulo });
      return true;
    }

    if (id === "equipe") {
      const extras = outros.filter((o) => o.nome.trim());
      if (!euAtendo && !extras.length && !jaTinha.profissionais) {
        setErro("Diga quem atende: você ou outra pessoa. A agenda precisa de alguém.");
        return false;
      }
      // [upstream-sus] Quem atende escolhe a profissão (CBO); cadastro novo não sai sem ela.
      if (euAtendo && !minhaCbo) {
        setErro("Escolha a sua profissão (CBO). Ela decide a ficha do prontuário.");
        return false;
      }
      const semCbo = extras.find((o) => !o.id && !o.cbo);
      if (semCbo) {
        setErro(`Escolha a profissão (CBO) de ${semCbo.nome.trim()}.`);
        return false;
      }
      if (euAtendo) await api.growth.primeiroAcessoEuAtendo({ funcao: minhaFuncao, registro: registro.trim(), cboCode: minhaCbo });
      // Quem saiu da lista (já salvo antes): sai da agenda. Com consulta marcada o servidor só desativa.
      for (const id of removidos) await api.growth.deleteProfessional(id);
      setRemovidos([]);
      // Cada linha vira um cadastro uma vez só: nova cria, salva e alterada atualiza, salva e igual fica.
      const gravados: Pessoa[] = [];
      for (const o of extras) {
        const dados = { nome: o.nome.trim(), funcao: o.funcao, cbo: o.cbo || "" };
        if (!o.id) {
          const r = (await api.growth.createProfessional({ name: dados.nome, role: dados.funcao, cboCode: dados.cbo })) as { professional?: { id?: string } };
          gravados.push({ ...dados, id: r.professional?.id, salvo: dados });
        } else {
          if (o.salvo?.nome !== dados.nome || o.salvo?.funcao !== dados.funcao || (o.salvo?.cbo || "") !== dados.cbo) {
            // CBO só vai quando foi escolhido (cadastro antigo sem CBO continua valendo).
            await api.growth.updateProfessional(o.id, { name: dados.nome, role: dados.funcao, ...(dados.cbo ? { cboCode: dados.cbo } : {}) });
          }
          gravados.push({ ...dados, id: o.id, salvo: dados });
        }
      }
      // A lista continua na tela: ao voltar a este passo a pessoa vê quem já está cadastrado.
      setOutros(gravados);
      setResumo((r) => ({ ...r, profissionais: gravados.length + (euAtendo || jaTinha.euAtendo ? 1 : 0) }));
      setEquipeSalva(true);
      return true;
    }

    if (id === "servicos") {
      const validos = servicos.filter((s) => s.nome.trim());
      if (!validos.length && !jaTinha.servicos && !servicosCriados.length) {
        setErro("Cadastre pelo menos um serviço. É ele que o paciente escolhe ao agendar.");
        return false;
      }
      const ids: string[] = [];
      for (const s of validos) {
        const r = (await api.growth.createService({
          name: s.nome.trim(),
          durationMin: Math.max(10, Number(s.minutos) || 30),
          priceCents: centavos(s.preco),
          category: "Consulta",
        })) as { service?: { id: string } };
        if (r.service?.id) ids.push(r.service.id);
      }
      setServicosCriados((v) => [...v, ...ids]);
      setServicos([]);
      setResumo((r) => ({ ...r, servicos: r.servicos + ids.length }));
      return true;
    }

    if (id === "pagamento") {
      const temChave = pix.chave.trim().length > 0;
      if (sinal && !temChave) {
        setErro("Para pedir sinal no Pix, ponha a chave Pix da clínica.");
        return false;
      }
      await api.growth.updateStudioClinic({
        ...(temChave
          ? { pixKey: pix.chave.trim(), pixKeyType: pix.tipo, pixMerchantName: pix.nome.trim().slice(0, 25), pixMerchantCity: pix.cidade.trim().slice(0, 15) }
          : {}),
        depositRequired: sinal,
        payAtClinic: sinal ? naClinica : true,
        // O texto da página acompanha a regra escolhida.
        heroSubheadline: sinal
          ? "Escolha o especialista, garanta a vaga com sinal abatido na consulta e chegue com a pré-triagem pronta."
          : "Escolha o especialista, marque o horário online e pague no dia da consulta.",
      });
      if (sinal) {
        const dep = centavos(valorSinal);
        for (const sid of servicosCriados) await api.growth.updateService(sid, { depositCents: dep });
      }
      setResumo((r) => ({ ...r, pix: temChave }));
      return true;
    }
    return true;
  }

  async function continuar() {
    if (busy) return;
    setBusy(true);
    setErro("");
    try {
      if (await salvarPasso()) {
        if (passo === PASSOS.length - 2) await api.growth.primeiroAcessoConcluir();
        setPasso((p) => Math.min(PASSOS.length - 1, p + 1));
      }
    } catch (e) {
      setErro(erroDe(e));
    } finally {
      setBusy(false);
    }
  }

  const ir = (section: AdminSection) => {
    onFechar(true);
    navigate(adminPathFor(section));
  };

  const atual = PASSOS[passo];
  const ultimo = passo === PASSOS.length - 1;

  return (
    <div className="pa" role="dialog" aria-modal="true" aria-label="Primeiro acesso" ref={topo}>
      <div className="pa-dentro">
        {/* Trilha: um ponto por passo, o atual em destaque. */}
        <ol className="pa-trilha" aria-label={`Passo ${passo + 1} de ${PASSOS.length}`}>
          {PASSOS.map((p, i) => (
            <li key={p.id} className={i < passo ? "is-feito" : i === passo ? "is-agora" : ""}>
              <span>{i < passo ? <Check size={11} strokeWidth={3} /> : i + 1}</span>
              <small>{p.titulo}</small>
            </li>
          ))}
        </ol>

        <header className="pa-cabeca">
          <span className={`pa-medalha t-${atual.tom}`}>
            <ClinicIcon name={atual.icone} tone={atual.tom} size={56} />
          </span>
          {atual.id === "oi" && (
            <>
              <h1>{primeiroNome ? `Oi, ${primeiroNome}!` : "Bem-vindo ao Bio Leitura!"}</h1>
              <p>
                {criar
                  ? "Você está vendo a clínica de exemplo, com pacientes de mentira para treinar. Agora vamos criar a sua: são 5 passos curtos e cada um já fica salvo."
                  : `Falta pouco para a ${clinica.nome || "sua clínica"} receber paciente. São 5 passos curtos e cada um já fica salvo.`}
              </p>
            </>
          )}
          {atual.id === "clinica" && (
            <>
              <h1>Sua clínica</h1>
              <p>É o que o paciente vê na página de agendamento e no WhatsApp.</p>
            </>
          )}
          {atual.id === "horario" && (
            <>
              <h1>Quando vocês atendem?</h1>
              <p>A agenda online só oferece horário dentro disto. Dá para mudar por profissional depois.</p>
            </>
          )}
          {atual.id === "equipe" && (
            <>
              <h1>Quem atende os pacientes?</h1>
              <p>Cada profissional ganha a própria agenda. O login da recepção e dos outros você cria depois, em Configurações.</p>
            </>
          )}
          {atual.id === "servicos" && (
            <>
              <h1>O que o paciente pode agendar?</h1>
              <p>Comece pelo principal. O resto você completa em Serviços.</p>
            </>
          )}
          {atual.id === "pagamento" && (
            <>
              <h1>Como o paciente paga?</h1>
              <p>O Pix cai direto na conta da clínica, sem passar pelo Bio Leitura. Dinheiro e cartão você registra no Financeiro.</p>
            </>
          )}
          {atual.id === "pronto" && (
            <>
              <h1>A {clinica.nome || "clínica"} está no ar!</h1>
              <p>A agenda já recebe paciente pelo link. Quando quiser, ligue o resto.</p>
            </>
          )}
        </header>

        <div className="pa-corpo">
          {atual.id === "oi" && (
            <ul className="pa-lista-passos">
              {PASSOS.slice(1, -1).map((p, i) => (
                <li key={p.id}>
                  <ClinicIcon name={p.icone} tone={p.tom} size={38} />
                  <span>
                    <strong>
                      {i + 1}. {p.titulo}
                    </strong>
                  </span>
                </li>
              ))}
            </ul>
          )}

          {atual.id === "clinica" && (
            <div className="pa-form">
              <label className="pa-campo is-cheio">
                <span>Nome da clínica</span>
                <input className="input" autoFocus value={clinica.nome} maxLength={140} onChange={(e) => setClinica({ ...clinica, nome: e.target.value })} placeholder="Ex.: Clínica Bem Viver" />
              </label>
              <label className="pa-campo is-cheio">
                <span>Especialidade</span>
                <input className="input" value={clinica.especialidade} maxLength={160} onChange={(e) => setClinica({ ...clinica, especialidade: e.target.value })} placeholder="Ex.: Clínica geral e pediatria" />
              </label>
              <label className="pa-campo is-cheio">
                <span>WhatsApp da clínica</span>
                <input className="input" inputMode="tel" value={clinica.whatsapp} maxLength={16} onChange={(e) => setClinica({ ...clinica, whatsapp: mascaraTelefone(e.target.value) })} placeholder="(11) 99999-9999" />
              </label>
              <label className="pa-campo">
                <span>Cidade</span>
                <input className="input" value={clinica.cidade} maxLength={80} onChange={(e) => setClinica({ ...clinica, cidade: e.target.value })} />
              </label>
              <label className="pa-campo is-uf">
                <span>UF</span>
                <input className="input" value={clinica.uf} maxLength={2} onChange={(e) => setClinica({ ...clinica, uf: e.target.value.toUpperCase() })} placeholder="SP" />
              </label>
              <label className="pa-campo is-cheio">
                <span>Endereço</span>
                <input className="input" value={clinica.endereco} maxLength={240} onChange={(e) => setClinica({ ...clinica, endereco: e.target.value })} placeholder="Rua, número, bairro" />
              </label>
            </div>
          )}

          {atual.id === "horario" && (
            <>
              <div className="pa-dias">
                {[1, 2, 3, 4, 5, 6, 0].map((d) => {
                  const dia = horas[d] || HORAS_PADRAO[d];
                  const muda = (p: Partial<Dia>) => setHoras({ ...horas, [d]: { ...dia, ...p } });
                  return (
                    <div key={d} className={`pa-dia${dia.enabled ? " is-on" : ""}`}>
                      <button type="button" role="switch" aria-checked={dia.enabled} aria-label={`Atende ${DIAS_LONGOS[d]}`} onClick={() => muda({ enabled: !dia.enabled })}>
                        <i aria-hidden="true" />
                        <strong>{DIAS_LONGOS[d]}</strong>
                      </button>
                      {dia.enabled ? (
                        <span className="pa-dia-horas">
                          <input className="input" type="time" aria-label={`${DIAS_LONGOS[d]}: abre`} value={dia.start} onChange={(e) => muda({ start: e.target.value })} />
                          <em>às</em>
                          <input className="input" type="time" aria-label={`${DIAS_LONGOS[d]}: fecha`} value={dia.end} onChange={(e) => muda({ end: e.target.value })} />
                        </span>
                      ) : (
                        <span className="pa-dia-fechado">Fechado</span>
                      )}
                    </div>
                  );
                })}
              </div>
              <p className="pa-nota">
                Na página vai aparecer: <strong>{rotulo}</strong>
              </p>
            </>
          )}

          {atual.id === "equipe" && (
            <>
              <button type="button" role="switch" aria-checked={euAtendo} className={`pa-opcao${euAtendo ? " is-on" : ""}`} onClick={() => setEuAtendo((v) => !v)}>
                <i aria-hidden="true" />
                <strong>Eu também atendo</strong>
                <span>Você ganha agenda e prontuário, e continua com a gestão.</span>
              </button>
              {euAtendo && (
                <div className="pa-form">
                  <label className="pa-campo">
                    <span>Sua função</span>
                    <select className="select" value={minhaFuncao} onChange={(e) => setMinhaFuncao(e.target.value)}>
                      {(FUNCOES.includes(minhaFuncao) ? FUNCOES : [minhaFuncao, ...FUNCOES]).map((f) => (
                        <option key={f}>{f}</option>
                      ))}
                    </select>
                  </label>
                  <label className="pa-campo">
                    <span>Registro (CRM, CRO…)</span>
                    <input className="input" value={registro} maxLength={80} onChange={(e) => setRegistro(e.target.value)} placeholder="Opcional" />
                  </label>
                  {/* [upstream-sus] Profissão pela tabela CBO (obrigatória). */}
                  <div className="pa-campo">
                    <span>Profissão (CBO)</span>
                    <CboPicker value={minhaCbo} onChange={(c) => setMinhaCbo(c)} />
                  </div>
                </div>
              )}
              <div className="pa-linhas">
                {outros.some((o) => o.id) && <p className="pa-nota">Já cadastrados na agenda. Pode corrigir o nome e a função aqui.</p>}
                {outros.map((o, i) => (
                  <div key={o.id || `novo-${i}`} className="pa-linha is-pessoa">
                    <input className="input" value={o.nome} autoFocus={!o.id && i === outros.length - 1} maxLength={120} placeholder="Nome do profissional" aria-label="Nome do profissional" onChange={(e) => setOutros(outros.map((x, j) => (j === i ? { ...x, nome: e.target.value } : x)))} />
                    <select className="select" value={o.funcao} aria-label="Função" onChange={(e) => setOutros(outros.map((x, j) => (j === i ? { ...x, funcao: e.target.value } : x)))}>
                      {/* Função cadastrada fora desta lista (ex.: pela tela de equipe) aparece como está. */}
                      {(FUNCOES.includes(o.funcao) ? FUNCOES : [o.funcao, ...FUNCOES]).map((f) => (
                        <option key={f}>{f}</option>
                      ))}
                    </select>
                    {/* [upstream-sus] CBO do profissional (obrigatório no cadastro novo). */}
                    <CboPicker value={o.cbo || ""} onChange={(c) => setOutros(outros.map((x, j) => (j === i ? { ...x, cbo: c } : x)))} />
                    <button
                      type="button"
                      className="pa-tirar"
                      aria-label={o.id ? `Tirar ${o.salvo?.nome || o.nome} da agenda` : "Tirar"}
                      title={o.id ? "Sai da agenda ao continuar" : undefined}
                      onClick={() => {
                        if (o.id) setRemovidos((r) => [...r, o.id as string]);
                        setOutros(outros.filter((_, j) => j !== i));
                      }}
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                ))}
                <button type="button" className="pa-mais" onClick={() => setOutros([...outros, { nome: "", funcao: "Médico(a)" }])}>
                  <Plus size={15} /> Outro profissional
                </button>
              </div>
            </>
          )}

          {atual.id === "servicos" && (
            <div className="pa-linhas">
              {jaTinha.servicos + servicosCriados.length > 0 && (
                <p className="pa-nota">
                  A clínica já tem {jaTinha.servicos + servicosCriados.length} serviço(s). Para mudar preço ou duração, use o menu Serviços; aqui dá para
                  acrescentar outros.
                </p>
              )}
              {servicos.map((s, i) => (
                <div key={i} className="pa-linha is-servico">
                  <input className="input" value={s.nome} maxLength={120} placeholder="Nome do serviço" aria-label="Nome do serviço" onChange={(e) => setServicos(servicos.map((x, j) => (j === i ? { ...x, nome: e.target.value } : x)))} />
                  <label className="pa-mini">
                    <input className="input" inputMode="numeric" value={s.minutos} aria-label="Duração em minutos" onChange={(e) => setServicos(servicos.map((x, j) => (j === i ? { ...x, minutos: e.target.value.replace(/\D/g, "") } : x)))} />
                    <span>min</span>
                  </label>
                  <label className="pa-mini is-preco">
                    <span>R$</span>
                    <input className="input" inputMode="decimal" value={s.preco} placeholder="0,00" aria-label="Preço" onChange={(e) => setServicos(servicos.map((x, j) => (j === i ? { ...x, preco: mascaraDinheiro(e.target.value) } : x)))} />
                  </label>
                  <button type="button" className="pa-tirar" aria-label="Tirar" onClick={() => setServicos(servicos.filter((_, j) => j !== i))}>
                    <Trash2 size={15} />
                  </button>
                </div>
              ))}
              <button type="button" className="pa-mais" onClick={() => setServicos([...servicos, { nome: "", minutos: "30", preco: "" }])}>
                <Plus size={15} /> Outro serviço
              </button>
            </div>
          )}

          {atual.id === "pagamento" && (
            <>
              <div className="pa-form">
                <label className="pa-campo">
                  <span>Tipo de chave Pix</span>
                  <select className="select" value={pix.tipo} onChange={(e) => setPix({ ...pix, tipo: e.target.value, chave: mascaraPix(e.target.value, pix.chave) })}>
                    {TIPOS_PIX.map(([v, l]) => (
                      <option key={v} value={v}>
                        {l}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="pa-campo">
                  <span>Chave</span>
                  <input
                    className="input"
                    value={pix.chave}
                    maxLength={140}
                    inputMode={pix.tipo === "cpf" || pix.tipo === "cnpj" ? "numeric" : pix.tipo === "telefone" ? "tel" : undefined}
                    onChange={(e) => setPix({ ...pix, chave: mascaraPix(pix.tipo, e.target.value) })}
                    placeholder={pix.tipo === "cpf" ? "000.000.000-00" : pix.tipo === "cnpj" ? "00.000.000/0000-00" : pix.tipo === "telefone" ? "(11) 99999-9999" : "Opcional"}
                  />
                </label>
                {pix.chave.trim() && (
                  <>
                    <label className="pa-campo">
                      <span>Nome de quem recebe</span>
                      <input className="input" value={pix.nome} maxLength={25} onChange={(e) => setPix({ ...pix, nome: e.target.value })} />
                    </label>
                    <label className="pa-campo">
                      <span>Cidade</span>
                      <input className="input" value={pix.cidade} maxLength={15} onChange={(e) => setPix({ ...pix, cidade: e.target.value })} />
                    </label>
                  </>
                )}
              </div>
              <div className="pa-opcoes">
                <button type="button" role="switch" aria-checked={sinal} className={`pa-opcao${sinal ? " is-on" : ""}`} onClick={() => setSinal((v) => !v)}>
                  <i aria-hidden="true" />
                  <strong>Pedir sinal no Pix</strong>
                  <span>Segura o horário marcado pelo site. Abate do valor no dia.</span>
                </button>
                <button
                  type="button"
                  role="switch"
                  aria-checked={!sinal || naClinica}
                  disabled={!sinal}
                  className={`pa-opcao${!sinal || naClinica ? " is-on" : ""}`}
                  onClick={() => setNaClinica((v) => !v)}
                >
                  <i aria-hidden="true" />
                  <strong>Deixar pagar na clínica</strong>
                  <span>{sinal ? "O paciente escolhe: sinal no Pix ou tudo no dia." : "Sem sinal, tudo é pago no dia, no dinheiro, cartão ou Pix."}</span>
                </button>
              </div>
              {sinal && (
                <label className="pa-campo pa-sinal">
                  <span>Valor do sinal</span>
                  <span className="pa-mini is-preco">
                    <span>R$</span>
                    <input className="input" inputMode="decimal" value={valorSinal} onChange={(e) => setValorSinal(mascaraDinheiro(e.target.value))} />
                  </span>
                </label>
              )}
            </>
          )}

          {atual.id === "pronto" && (
            <>
              <div className="pa-medalhas">
                <div className="pa-num t-menta">
                  <ClinicIcon name="stethoscope" tone="menta" size={44} />
                  <small>Profissionais</small>
                  <strong>{equipeSalva ? resumo.profissionais : jaTinha.profissionais}</strong>
                </div>
                <div className="pa-num t-ambar">
                  <ClinicIcon name="listChecks" tone="ambar" size={44} />
                  <small>Serviços</small>
                  <strong>{jaTinha.servicos + resumo.servicos}</strong>
                </div>
                <div className="pa-num t-agua">
                  <ClinicIcon name="qrCode" tone="agua" size={44} />
                  <small>Pix</small>
                  <strong>{resumo.pix || jaTinha.pix ? "Pronto" : "Depois"}</strong>
                </div>
              </div>
              <div className="pa-proximos">
                {slug && (
                  <a className="pa-proximo" href={`/c/${slug}`} target="_blank" rel="noreferrer">
                    <ClinicIcon name="calendarCheck" tone="azul" size={40} />
                    <strong>Ver minha página</strong>
                    <span>O link que vai no Instagram e no WhatsApp</span>
                    <ExternalLink size={14} />
                  </a>
                )}
                <button type="button" className="pa-proximo" onClick={() => ir("configuracoes")}>
                  <ClinicIcon name="whatsapp" tone="menta" size={40} />
                  <strong>Conectar o WhatsApp</strong>
                  <span>E criar o login da recepção e da equipe</span>
                  <ArrowRight size={14} />
                </button>
                <button type="button" className="pa-proximo" onClick={() => ir("ia")}>
                  <ClinicIcon name="sparkle" tone="lilas" size={40} />
                  <strong>Ligar a IA</strong>
                  <span>Atendimento no WhatsApp e assistente do médico</span>
                  <ArrowRight size={14} />
                </button>
              </div>
            </>
          )}

          {erro && (
            <p className="pa-erro" role="alert">
              {erro}
            </p>
          )}
        </div>

        <footer className="pa-pe">
          {ultimo ? (
            <button type="button" className="btn btn-primary pa-principal" onClick={() => ir("dashboard")}>
              Ir para o painel <ArrowRight size={16} />
            </button>
          ) : (
            <>
              <div className="pa-botoes">
                {passo > 0 && (
                  <button type="button" className="btn btn-secondary" onClick={() => setPasso((p) => p - 1)} disabled={busy}>
                    <ArrowLeft size={16} /> Voltar
                  </button>
                )}
                <button type="button" className="btn btn-primary pa-principal" onClick={() => void continuar()} disabled={busy}>
                  {busy ? "Salvando…" : passo === 0 ? (criar ? "Criar minha clínica" : "Começar") : passo === PASSOS.length - 2 ? "Concluir" : "Continuar"}
                  {!busy && <ArrowRight size={16} />}
                </button>
              </div>
              <button type="button" className="pa-depois" onClick={() => onFechar(false)}>
                Fazer depois
              </button>
            </>
          )}
        </footer>
      </div>
    </div>
  );
};
