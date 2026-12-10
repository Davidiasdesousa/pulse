import { fileURLToPath } from "node:url";
import { hashPassword, hashSecret } from "./db.mjs";
import { generatePixPayload } from "./pix.mjs";
import { lockResource } from "./data/locks.mjs";
import { isSaasMode } from "./contas.mjs";
import { DEMO_API_KEY } from "./security.mjs";
import { specialtyFromCbo } from "./cbo.mjs"; // [upstream-sus]

const DEFAULT_HOURS = {
  0: { enabled: false, start: "08:00", end: "12:00", lunchStart: "", lunchEnd: "" },
  1: { enabled: true, start: "08:00", end: "19:00", lunchStart: "12:00", lunchEnd: "13:00" },
  2: { enabled: true, start: "08:00", end: "19:00", lunchStart: "12:00", lunchEnd: "13:00" },
  3: { enabled: true, start: "08:00", end: "19:00", lunchStart: "12:00", lunchEnd: "13:00" },
  4: { enabled: true, start: "08:00", end: "19:00", lunchStart: "12:00", lunchEnd: "13:00" },
  5: { enabled: true, start: "08:00", end: "18:00", lunchStart: "12:00", lunchEnd: "13:00" },
  6: { enabled: true, start: "08:00", end: "13:00", lunchStart: "", lunchEnd: "" },
};

function getSaoPauloDateParts(baseDate = new Date()) {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const [y, m, d] = fmt.format(baseDate).split("-").map(Number);
  return { y, m, d };
}

function makeDateOffset(daysOffset, hh = 9, mm = 0, baseDate = new Date()) {
  const { y, m, d } = getSaoPauloDateParts(baseDate);
  const dt = new Date(Date.UTC(y, m - 1, d + daysOffset, 12, 0, 0));
  const yy = dt.getUTCFullYear();
  const mo = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const da = String(dt.getUTCDate()).padStart(2, "0");
  const H = String(hh).padStart(2, "0");
  const M = String(mm).padStart(2, "0");
  return `${yy}-${mo}-${da}T${H}:${M}:00-03:00`;
}

/**
 * Instante (created_at, paid_at, confirmed_at...) em UTC com Z, como o app grava (D4): as
 * consultas por faixa comparam texto (ex.: mes de SP em UTC, `monthRangeSp`). So a agenda
 * (starts_at/ends_at) fica no horario local com -03:00, porque e comparada pela data local.
 */
function makeInstant(daysOffset, hh = 9, mm = 0, baseDate = new Date()) {
  return new Date(makeDateOffset(daysOffset, hh, mm, baseDate)).toISOString();
}

function makeDateOnly(daysOffset, baseDate = new Date()) {
  return makeDateOffset(daysOffset, 12, 0, baseDate).slice(0, 10);
}

function addMinutesIso(isoStr, minutes) {
  const d = new Date(isoStr);
  const end = new Date(d.getTime() + minutes * 60_000);
  const localMs = end.getTime() - 3 * 3600_000;
  const ld = new Date(localMs);
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${ld.getUTCFullYear()}-${pad(ld.getUTCMonth() + 1)}-${pad(ld.getUTCDate())}` +
    `T${pad(ld.getUTCHours())}:${pad(ld.getUTCMinutes())}:00-03:00`
  );
}

function buildPix(clinic, amountCents, txid, description) {
  if (!amountCents || amountCents <= 0) {
    return { txid: "", payload: "" };
  }
  const res = generatePixPayload({
    key: clinic.pix_key,
    keyType: clinic.pix_key_type,
    merchantName: clinic.pix_merchant_name,
    merchantCity: clinic.pix_merchant_city,
    amountCents,
    txid,
    description,
  });
  return { txid: res.txid, payload: res.payload };
}

/**
 * Histórico de 12 meses da clínica de demonstração (cli_helena): consultas, planos
 * e despesas fixas, crescendo devagar mês a mês. Serve para o Financeiro ter
 * gráfico de verdade. Só roda se a clínica existe e ainda não tem esse histórico.
 */
export async function seedHistoricoFinanceiro(db, now = new Date()) {
  return db.tx((tx) => inserirHistoricoFinanceiro(tx, now));
}

async function inserirHistoricoFinanceiro(tx, now) {
  if (!await tx.one("SELECT 1 FROM clinics WHERE id = 'cli_helena'")) return 0;
  if (await tx.one("SELECT 1 FROM transactions WHERE id LIKE 'tx_hist_%' LIMIT 1")) return 0;
  let seed = 42;
  const rnd = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const pats = await tx.all("SELECT id, name FROM patients WHERE clinic_id = 'cli_helena'");
  const profs = ["prof_helena", "prof_rafael", "prof_camila"];
  const servicos = [
    ["Consulta Clínica Completa", 42000],
    ["Protocolo Metabólico", 46000],
    ["Consulta Cardiológica", 49000],
    ["Check-up Executivo", 68000],
    ["Bioimpedância", 18000],
    ["Retorno", 22000],
  ];
  const metodos = ["pix", "pix", "pix", "pix", "cartao_credito", "cartao_credito", "cartao_debito", "dinheiro"];
  const { y, m, d } = getSaoPauloDateParts(now);
  const ins = `
    INSERT INTO transactions (id, clinic_id, patient_id, professional_id, type, category, description, amount_cents, method, status, due_date, paid_at, created_at)
    VALUES (?, 'cli_helena', ?, ?, ?, ?, ?, ?, ?, 'paid', ?, ?, ?)
  `;
  let n = 0;
  const pad = (x) => String(x).padStart(2, "0");
  for (let k = 11; k >= 0; k -= 1) {
    const dt = new Date(Date.UTC(y, m - 1 - k, 1));
    const yy = dt.getUTCFullYear();
    const mm = pad(dt.getUTCMonth() + 1);
    const ultimoDia = k === 0 ? d - 1 : 28;
    if (ultimoDia < 1) continue;
    // Horario local de SP; vira instante UTC (Z) no INSERT, e o vencimento e a data local.
    const quando = (dia, h = 10) => `${yy}-${mm}-${pad(dia)}T${pad(h)}:${pad(Math.floor(rnd() * 60))}:00-03:00`;
    const utc = (local) => new Date(local).toISOString();
    // Receitas: o volume sobe uns 4% ao mês, com um mês fraco no meio do ano.
    const volume = Math.round((30 + (11 - k) * 1.6) * (k === 6 ? 0.8 : 1) * (ultimoDia / 28));
    for (let i = 0; i < volume; i += 1) {
      const [nome, preco] = pick(servicos);
      const p = pick(pats);
      const dia = 1 + Math.floor(rnd() * ultimoDia);
      const at = quando(dia, 8 + Math.floor(rnd() * 10));
      n += 1;
      await tx.run(ins, [`tx_hist_${yy}${mm}_${i}`, p.id, pick(profs), "income", "consulta", `${nome} (${p.name})`, preco, pick(metodos), at.slice(0, 10), utc(at), utc(at)]);
    }
    if (k === 0) continue;
    // Despesas do mês.
    const desp = [
      ["aluguel", "Aluguel e Condomínio · Conj. 82 Jardins", 420000, "transferencia", 5],
      ["insumos", "Insumos clínicos e esterilização", 60000 + Math.round(rnd() * 30000), "pix", 12],
      ["folha", "Folha da recepção e enfermagem", 310000, "transferencia", 25],
      ["software", "Sistemas, internet e telefone", 38000, "cartao_credito", 10],
    ];
    if (k % 2 === 0) desp.push(["marketing", "Google Ads · Campanha Check-up", 90000 + Math.round(rnd() * 40000), "cartao_credito", 15]);
    for (const [i, [cat, desc, valor, met, dia]] of desp.entries()) {
      const at = quando(dia, 9);
      n += 1;
      await tx.run(ins, [`tx_hist_${yy}${mm}_d${i}`, null, null, "expense", cat, desc, valor, met, at.slice(0, 10), utc(at), utc(at)]);
    }
  }
  return n;
}

/** Conta das clinicas de exemplo (M6-T1). */
export const SEED_ACCOUNT_ID = "acc_exemplo";

export async function seedDatabase(db, { force = false, now = new Date(), withDemoUser = true } = {}) {
  const nowIso = now.toISOString();

  return await db.tx(async (tx) => {
    // Checagem dentro da tx: duas chamadas simultaneas nao populam duas vezes (no Postgres,
    // com a trava abaixo, D20).
    await lockResource(tx, "seed", "global");
    const existing = await tx.one("SELECT COUNT(*) AS total FROM clinics");
    if (!force && existing && existing.total > 0) {
      return { seeded: false, reason: "already_populated" };
    }
    // Revisao M11 (dados I-1 e menor 5): no SaaS os exemplos (conta sem dono, site e agendamento
    // publicos) so entram com PULSO_DEMO=1 e so num banco novo. Conta existente (mesmo purgada)
    // quer dizer que o banco ja e de producao: clinicas zeradas nao trazem os exemplos de volta.
    if (!force && isSaasMode()) {
      if (process.env.PULSO_DEMO !== "1") return { seeded: false, reason: "saas_sem_demo" };
      if (Number((await tx.one("SELECT COUNT(*) AS n FROM accounts"))?.n || 0) > 0) return { seeded: false, reason: "already_populated" };
    }

    if (force) {
      await tx.script(`
        DELETE FROM webhook_logs;
        DELETE FROM webhooks;
        DELETE FROM recovery_actions;
        DELETE FROM transactions;
        DELETE FROM proposals;
        DELETE FROM clinical_notes;
        DELETE FROM appointments;
        DELETE FROM patients;
        DELETE FROM services;
        DELETE FROM professionals;
        DELETE FROM api_keys;
        DELETE FROM sessions;
        DELETE FROM users;
        DELETE FROM clinics;
        DELETE FROM accounts;
      `);
    }

    const clinics = [
      {
        id: "cli_helena",
        slug: "dra-helena-vilar",
        name: "Dra. Helena Vilar · Clínica Médica",
        specialty: "Clínica Médica, Check-up & Longevidade",
        tagline: "Medicina de precisão com horário pontual e cuidado contínuo.",
        hero_headline: "Consulta médica sem espera e com plano claro na primeira visita.",
        hero_subheadline:
          "Escolha seu horário real agora mesmo, garanta a vaga com sinal abatido na consulta e chegue com a pré-triagem pronta.",
        palette: "azul",
        primary_color: "#1a5cff",
        phone: "(11) 3082-4410",
        whatsapp: "5511998423100",
        email: "atendimento@drahelenavilar.com.br",
        address: "Rua Oscar Freire, 1420 · Conj. 82 · Jardins",
        city: "São Paulo",
        state: "SP",
        maps_url: "https://maps.google.com/?q=Rua+Oscar+Freire+1420+Sao+Paulo",
        google_rating: 4.9,
        google_reviews_count: 248,
        pix_key: "38492014000185",
        pix_key_type: "cnpj",
        pix_merchant_name: "CLINICA HELENA VILAR",
        pix_merchant_city: "SAO PAULO",
        deposit_policy:
          "O sinal via Pix reserva sua cadeira na hora e é abatido 100% no valor da consulta. Reagendamento gratuito até 12h antes.",
        deposit_required: 1,
        avg_ticket_cents: 44000,
        opening_hours_json: JSON.stringify(DEFAULT_HOURS),
        opening_hours_label: "Segunda a sexta, 8h às 19h · Sábado, 8h às 13h",
        hero_image: "/clinica/medico-1.webp",
        gallery_json: JSON.stringify([
          { url: "/clinica/p39192339.webp", caption: "Consulta com tempo para ouvir e explicar" },
          { url: "/clinica/06.webp", caption: "Corredor e salas de atendimento" },
          { url: "/clinica/p13060576.webp", caption: "Plano de cuidado entregue por escrito" },
          { url: "/clinica/p19963293.webp", caption: "Avaliação clínica completa" },
          { url: "/clinica/p5407251.webp", caption: "Exames revisados com calma" },
        ]),
        testimonials_json: JSON.stringify([
          {
            author: "Mariana Albuquerque",
            role: "Paciente há 2 anos · Google",
            rating: 5,
            text: "Agendei às 22h de domingo pelo site, paguei o sinal no Pix e na segunda às 10h fui atendida no minuto exato. Saí com todos os pedidos de exame e protocolo pronto.",
          },
          {
            author: "Ricardo Peixoto",
            role: "Check-up Executivo · Google",
            rating: 5,
            text: "A pré-triagem no celular poupou 20 minutos na recepção. A Dra. Helena já abriu o prontuário sabendo meu histórico inteiro. Atendimento raro em São Paulo.",
          },
          {
            author: "Fernanda Telles",
            role: "Protocolo Metabólico · Google",
            rating: 5,
            text: "Zero pressa na consulta. Em 90 dias reduzi 8kg de gordura visceral e normalizei ferritina e vitamina D com acompanhamento real entre retornos.",
          },
        ]),
        faqs_json: JSON.stringify([
          {
            q: "Por que existe um sinal no Pix ao agendar?",
            a: "O sinal garante exclusividade do horário na agenda médica e elimina atrasos causados por faltas. Ele é abatido integralmente no valor da consulta no dia do atendimento.",
          },
          {
            q: "Posso reagendar se tiver um imprevisto?",
            a: "Sim. Pelo próprio link de confirmação que você recebe ao agendar, é possível escolher outro horário livre em 1 clique com até 12 horas de antecedência, mantendo o sinal pago.",
          },
          {
            q: "Vocês emitem nota fiscal para reembolso de convênio?",
            a: "Sim. Emitimos nota fiscal médica completa e relatório clínico detalhado logo após a consulta para solicitação de reembolso junto ao seu plano de saúde.",
          },
          {
            q: "O que é a pré-triagem digital?",
            a: "É uma ficha rápida de 2 minutos preenchida no celular com suas queixas, alergias e medicações em uso. Ela cai direto no prontuário da médica antes da sua chegada.",
          },
        ]),
        tv_notice:
          "Bem-vindo à Clínica Dra. Helena Vilar · Acompanhe sua chamada no painel. Nota fiscal para reembolso disponível na recepção.",
        is_demo: 0,
      },
      {
        id: "cli_odontoprime",
        slug: "instituto-odontoprime",
        name: "Instituto OdontoPrime",
        specialty: "Odontologia Estética, Implantes & Reabilitação",
        tagline: "Planejamento digital 3D, clareamento sem sensibilidade e implantes guiados.",
        hero_headline: "Seu sorriso planejado em 3D com transparência total antes de começar.",
        hero_subheadline:
          "Agende sua avaliação digital direto no site, evite fila de WhatsApp e receba seu plano de tratamento completo no celular.",
        palette: "verde",
        primary_color: "#0f766e",
        phone: "(41) 3244-8820",
        whatsapp: "5541997158820",
        email: "contato@odontoprime.com.br",
        address: "Av. do Batel, 1680 · Sala 404 · Batel",
        city: "Curitiba",
        state: "PR",
        maps_url: "https://maps.google.com/?q=Av+do+Batel+1680+Curitiba",
        google_rating: 5.0,
        google_reviews_count: 312,
        pix_key: "pix@odontoprime.com.br",
        pix_key_type: "email",
        pix_merchant_name: "INSTITUTO ODONTOPRIME",
        pix_merchant_city: "CURITIBA",
        deposit_policy:
          "Sinal de reserva 100% abatido no seu tratamento ou profilaxia. Reagendamento livre com 12h de aviso pelo link.",
        deposit_required: 1,
        avg_ticket_cents: 52000,
        opening_hours_json: JSON.stringify(DEFAULT_HOURS),
        opening_hours_label: "Segunda a sexta, 8h30 às 19h · Sábado, 8h30 às 13h",
        hero_image: "/clinica/medico-2.webp",
        gallery_json: JSON.stringify([
          { url: "/clinica/06.webp", caption: "Corredor e salas individuais" },
          { url: "/clinica/p39192339.webp", caption: "Avaliação com tempo para explicar o tratamento" },
          { url: "/clinica/p13060576.webp", caption: "Plano de tratamento entregue por escrito" },
        ]),
        testimonials_json: JSON.stringify([
          {
            author: "Gustavo Ferraz",
            role: "Implante Guiado · Google",
            rating: 5,
            text: "Fiz implante com cirurgia guiada sem dor alguma. A proposta digital deixou cada etapa e parcela cristalina antes mesmo de eu sair da avaliação.",
          },
          {
            author: "Patrícia Lemos",
            role: "Lentes em Porcelana · Google",
            rating: 5,
            text: "Resultado super natural, ninguém diz que são lentes. Adorei poder escolher o horário pelo celular e receber lembrete automático de manutenção.",
          },
        ]),
        faqs_json: JSON.stringify([
          {
            q: "A avaliação digital inclui escaneamento 3D?",
            a: "Sim, realizamos fotografias clínicas de estúdio e escaneamento intraoral 3D para mostrar a simulação do seu tratamento na mesma semana.",
          },
          {
            q: "Posso parcelar planos de tratamento?",
            a: "Sim, oferecemos parcelamento em até 10x sem juros no cartão ou 10% de desconto à vista no Pix direto pelo link da sua proposta.",
          },
        ]),
        tv_notice:
          "Instituto OdontoPrime · Estacionamento conveniado no subsolo (valide seu ticket na recepção).",
        is_demo: 0,
      },
    ];

    const insertClinic = `
      INSERT INTO clinics (
        id, slug, name, specialty, tagline, hero_headline, hero_subheadline,
        palette, primary_color, phone, whatsapp, email, address, city, state,
        maps_url, google_rating, google_reviews_count, pix_key, pix_key_type,
        pix_merchant_name, pix_merchant_city, deposit_policy, deposit_required,
        avg_ticket_cents, opening_hours_json, opening_hours_label, hero_image,
        gallery_json, testimonials_json, faqs_json, tv_notice, is_demo,
        created_at, updated_at, account_id
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )
    `;

    // M6-T1: as clinicas de exemplo ficam numa conta propria (ativa, sem plano). O dono entra
    // depois: a conta demo (abaixo) ou quem fizer o /setup da instalacao.
    await tx.run(
      "INSERT INTO accounts (id, name, owner_user_id, status, created_at, updated_at) VALUES (?, ?, NULL, 'active', ?, ?) ON CONFLICT (id) DO NOTHING",
      [SEED_ACCOUNT_ID, "Clínicas de exemplo", nowIso, nowIso],
    );

    // created_at distinto por clinica (1 ms, na ordem da lista): "ORDER BY created_at" nao
    // depende da ordem fisica das linhas para desempatar (o SQLite devolve na ordem de
    // insercao; o Postgres nao garante ordem nenhuma no empate).
    const criadaEm = (i) => new Date(now.getTime() - (clinics.length - i)).toISOString();
    for (const [i, c] of clinics.entries()) {
      await tx.run(insertClinic, [
        c.id, c.slug, c.name, c.specialty, c.tagline, c.hero_headline, c.hero_subheadline,
        c.palette, c.primary_color, c.phone, c.whatsapp, c.email, c.address, c.city, c.state,
        c.maps_url, c.google_rating, c.google_reviews_count, c.pix_key, c.pix_key_type,
        c.pix_merchant_name, c.pix_merchant_city, c.deposit_policy, c.deposit_required,
        c.avg_ticket_cents, c.opening_hours_json, c.opening_hours_label, c.hero_image,
        c.gallery_json, c.testimonials_json, c.faqs_json, c.tv_notice, c.is_demo,
        criadaEm(i), nowIso, SEED_ACCOUNT_ID
]);
    }

    const clinicMap = Object.fromEntries(clinics.map((c) => [c.id, c]));

    // Usuario de DEMONSTRACAO (admin@pulso.clinic / pulso2026). So existe quando o modo
    // demo esta ligado; em producao o dono real e criado pela tela de instalacao.
    if (withDemoUser) {
      await tx.run(`
        INSERT INTO users (id, name, email, password_hash, role, default_clinic_id, active, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?)
      `, [
        "usr_admin",
        "Dra. Helena Vilar",
        "admin@pulso.clinic",
        hashPassword("pulso2026"),
        "owner",
        "cli_helena",
        nowIso
]);
      const memberInsert = "INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, ?, 'owner', ?) ON CONFLICT DO NOTHING";
      for (const c of clinics) await tx.run(memberInsert, ["usr_admin", c.id, nowIso]);
      await tx.run("UPDATE accounts SET owner_user_id = ? WHERE id = ?", ["usr_admin", SEED_ACCOUNT_ID]);
    }

    const professionals = [
      {
        id: "prof_helena",
        cbo_code: "2251-25", // [upstream-sus]
        clinic_id: "cli_helena",
        name: "Dra. Helena Vilar",
        role: "Clínica Médica & Longevidade",
        registry: "CRM-SP 184.920 · RQE 88.210",
        bio: "Formada pela USP com residência no Hospital das Clínicas. Foco em check-up profundo, saúde metabólica e prevenção personalizada.",
        avatar_url: "/clinica/medico-1.webp",
        room_name: "Consultório 01",
        commission_pct: 55,
        slot_interval_min: 30,
      },
      {
        id: "prof_rafael",
        cbo_code: "2251-20", // [upstream-sus]
        clinic_id: "cli_helena",
        name: "Dr. Rafael Nogueira",
        role: "Cardiologia & Medicina Preventiva",
        registry: "CRM-SP 192.410 · RQE 94.105",
        bio: "Especialista pelo InCor em avaliação cardiovascular executiva, hipertensão resistente e retorno seguro ao esporte.",
        avatar_url: "/clinica/medico-2.webp",
        room_name: "Consultório 02",
        commission_pct: 50,
        slot_interval_min: 30,
      },
      {
        id: "prof_camila",
        cbo_code: "2251-18", // [upstream-sus]
        clinic_id: "cli_helena",
        name: "Dra. Camila Duarte",
        role: "Nutrologia Clínica & Metabolismo",
        registry: "CRM-SP 201.835 · RQE 101.430",
        bio: "Protocolos baseados em exames laboratoriais e bioimpedância para recomposição corporal, sono e energia diária.",
        avatar_url: "/clinica/06.webp",
        room_name: "Consultório 03",
        commission_pct: 45,
        slot_interval_min: 30,
      },
      {
        id: "prof_bruno",
        cbo_code: "2232-24", // [upstream-sus]
        clinic_id: "cli_odontoprime",
        name: "Dr. Bruno Alencar",
        role: "Implantodontia & Reabilitação 3D",
        registry: "CRO-PR 28.419",
        bio: "Mestre em Implantodontia com mais de 1.800 cirurgias guiadas e protocolos de carga imediata.",
        avatar_url: "/clinica/medico-2.webp",
        room_name: "Sala Clínica 01",
        commission_pct: 50,
        slot_interval_min: 30,
      },
      {
        id: "prof_larissa",
        cbo_code: "2232-08", // [upstream-sus]
        clinic_id: "cli_odontoprime",
        name: "Dra. Larissa Mendes",
        role: "Estética Dental & Harmonização",
        registry: "CRO-PR 31.082",
        bio: "Especialista em lentes de contato em porcelana ultrafina, clareamento sem dor e profilaxia preventiva.",
        avatar_url: "/clinica/medico-1.webp",
        room_name: "Sala Clínica 02",
        commission_pct: 45,
        slot_interval_min: 30,
      },
    ];

    const insertProf = `
      INSERT INTO professionals (
        id, clinic_id, name, role, cbo_code, specialty_key, registry, bio, avatar_url, room_name,
        commission_pct, slot_interval_min, schedule_json, active, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
    `;

    for (const p of professionals) {
      await tx.run(insertProf, [
        p.id, p.clinic_id, p.name, p.role, p.cbo_code, specialtyFromCbo(p.cbo_code), p.registry, p.bio, p.avatar_url,
        p.room_name, p.commission_pct, p.slot_interval_min, JSON.stringify(DEFAULT_HOURS), nowIso
]);
    }

    // A dona da demonstracao tambem atende: gestao + consultorio, ligada ao cadastro dela na agenda.
    if (withDemoUser) {
      await tx.run("UPDATE clinic_members SET accesses = 'gestao,profissional', professional_id = 'prof_helena' WHERE user_id = 'usr_admin' AND clinic_id = 'cli_helena'");
    }

    const services = [
      {
        id: "srv_consulta_clinica",
        clinic_id: "cli_helena",
        name: "Consulta Clínica Completa",
        category: "Consulta",
        description: "Avaliação integral de 60 minutos, revisão de exames, mapa de riscos e plano de ação escrito.",
        duration_min: 60,
        price_cents: 42000,
        deposit_cents: 9000,
        return_cycle_days: 180,
        featured: 1,
        sort_order: 1,
      },
      {
        id: "srv_checkup_executivo",
        clinic_id: "cli_helena",
        name: "Check-up Executivo + ECG",
        category: "Check-up",
        description: "Eletrocardiograma em consultório, bioimpedância segmentar e painel completo de longevidade.",
        duration_min: 75,
        price_cents: 68000,
        deposit_cents: 15000,
        return_cycle_days: 365,
        featured: 1,
        sort_order: 2,
      },
      {
        id: "srv_protocolo_metabolico",
        clinic_id: "cli_helena",
        name: "Protocolo Metabólico & Nutrologia",
        category: "Nutrologia",
        description: "Investigação de cansaço, tireoide, composição corporal e estratégia nutricional personalizada.",
        duration_min: 50,
        price_cents: 46000,
        deposit_cents: 10000,
        return_cycle_days: 90,
        featured: 1,
        sort_order: 3,
      },
      {
        id: "srv_cardiologia",
        clinic_id: "cli_helena",
        name: "Consulta Cardiológica Preventiva",
        category: "Cardiologia",
        description: "Risco cardiovascular, ajuste pressórico e liberação clínica para treinos de alta intensidade.",
        duration_min: 50,
        price_cents: 49000,
        deposit_cents: 11000,
        return_cycle_days: 180,
        featured: 1,
        sort_order: 4,
      },
      {
        id: "srv_bioimpedancia",
        clinic_id: "cli_helena",
        name: "Bioimpedância + Plano Alimentar",
        category: "Nutrologia",
        description: "Leitura corporal precisa com metas claras de massa magra e gordura visceral para 60 dias.",
        duration_min: 45,
        price_cents: 32000,
        deposit_cents: 8000,
        return_cycle_days: 60,
        featured: 1,
        sort_order: 5,
      },
      {
        id: "srv_retorno_exames",
        clinic_id: "cli_helena",
        name: "Retorno de Exames & Ajustes",
        category: "Retorno",
        description: "Leitura detalhada de exames laboratoriais e recalibração de suplementação e conduta.",
        duration_min: 30,
        price_cents: 24000,
        deposit_cents: 6000,
        return_cycle_days: 90,
        featured: 0,
        sort_order: 6,
      },
      {
        id: "srv_odonto_avaliacao",
        clinic_id: "cli_odontoprime",
        name: "Avaliação Digital 3D + Scanner",
        category: "Diagnóstico",
        description: "Escaneamento intraoral em alta definição, fotos de estúdio e plano de tratamento transparente.",
        duration_min: 45,
        price_cents: 25000,
        deposit_cents: 7500,
        return_cycle_days: 180,
        featured: 1,
        sort_order: 1,
      },
      {
        id: "srv_odonto_profilaxia",
        clinic_id: "cli_odontoprime",
        name: "Profilaxia Premium + Ultrassom",
        category: "Prevenção",
        description: "Remoção de tártaro sem sensibilidade, jato de bicarbonato suave e polimento protetor.",
        duration_min: 50,
        price_cents: 36000,
        deposit_cents: 9000,
        return_cycle_days: 180,
        featured: 1,
        sort_order: 2,
      },
      {
        id: "srv_odonto_clareamento",
        clinic_id: "cli_odontoprime",
        name: "Clareamento Dental a Laser",
        category: "Estética",
        description: "Sessão clínica com dessensibilizante incluso e kit de manutenção supervisionado.",
        duration_min: 60,
        price_cents: 98000,
        deposit_cents: 20000,
        return_cycle_days: 365,
        featured: 1,
        sort_order: 3,
      },
      {
        id: "srv_odonto_lentes",
        clinic_id: "cli_odontoprime",
        name: "Planejamento Lentes em Porcelana",
        category: "Estética",
        description: "Mockup em boca para você aprovar o sorriso novo antes de qualquer preparo dental.",
        duration_min: 60,
        price_cents: 45000,
        deposit_cents: 12000,
        return_cycle_days: 180,
        featured: 1,
        sort_order: 4,
      },
      {
        id: "srv_odonto_implante",
        clinic_id: "cli_odontoprime",
        name: "Manutenção de Implantes",
        category: "Implantes",
        description: "Higienização específica, checagem oclusal e radiografia de controle semestral.",
        duration_min: 45,
        price_cents: 39000,
        deposit_cents: 9000,
        return_cycle_days: 180,
        featured: 1,
        sort_order: 5,
      },
    ];

    const insertService = `
      INSERT INTO services (
        id, clinic_id, name, category, description, duration_min,
        price_cents, deposit_cents, return_cycle_days, featured, active, sort_order, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `;

    for (const s of services) {
      await tx.run(insertService, [
        s.id, s.clinic_id, s.name, s.category, s.description, s.duration_min,
        s.price_cents, s.deposit_cents, s.return_cycle_days, s.featured, s.sort_order, nowIso
]);
    }

    const patients = [
      {
        id: "pat_01",
        clinic_id: "cli_helena",
        name: "Mariana Albuquerque",
        phone: "5511988124401",
        email: "mariana.albuquerque@email.com",
        cpf: "345.128.902-11",
        birth_date: "1989-04-17",
        stage: "confirmado",
        estimated_value_cents: 68000,
        source: "site",
        utm_source: "google",
        utm_campaign: "checkup-jardins",
        allergies: "Dipirona (urticária leve)",
        medications: "Levotiroxina 50mcg em jejum",
        blood_type: "A+",
        chief_complaint: "Check-up anual e cansaço no fim da tarde",
        last_visit_at: makeInstant(-140, 10, 0, now),
        created_days_ago: 12,
      },
      {
        id: "pat_02",
        clinic_id: "cli_helena",
        name: "Ricardo Peixoto",
        phone: "5511991042219",
        email: "ricardo.peixoto@empresa.com.br",
        cpf: "221.654.819-04",
        birth_date: "1982-11-03",
        stage: "em_tratamento",
        estimated_value_cents: 240000,
        source: "google",
        utm_source: "google",
        utm_campaign: "cardiologia-sp",
        allergies: "Nenhuma conhecida",
        medications: "Losartana 50mg 1x/dia",
        blood_type: "O+",
        chief_complaint: "Acompanhamento cardiológico e retorno para corrida",
        last_visit_at: makeInstant(-6, 15, 0, now),
        created_days_ago: 45,
      },
      {
        id: "pat_03",
        clinic_id: "cli_helena",
        name: "Beatriz Vasconcelos",
        phone: "5511976318840",
        email: "bia.vasconcelos@email.com",
        cpf: "412.900.115-28",
        birth_date: "1993-07-22",
        stage: "avaliado",
        estimated_value_cents: 215000,
        source: "instagram",
        utm_source: "instagram",
        utm_campaign: "protocolo-metabolico",
        allergies: "Sulfa",
        medications: "Vitamina D 2000 UI",
        blood_type: "B+",
        chief_complaint: "Queda de cabelo, sono leve e resistência insulínica",
        last_visit_at: makeInstant(-6, 11, 0, now),
        created_days_ago: 18,
      },
      {
        id: "pat_04",
        clinic_id: "cli_helena",
        name: "Carlos Eduardo Menezes",
        phone: "5511982257710",
        email: "cadu.menezes@email.com",
        cpf: "198.442.310-90",
        birth_date: "1977-02-11",
        stage: "agendado",
        estimated_value_cents: 68000,
        source: "site",
        utm_source: "google",
        utm_campaign: "checkup-executivo",
        allergies: "AINEs (ibuprofeno)",
        medications: "Rosuvastatina 10mg à noite",
        blood_type: "O-",
        chief_complaint: "Check-up executivo solicitado pela empresa",
        last_visit_at: null,
        created_days_ago: 2,
      },
      {
        id: "pat_05",
        clinic_id: "cli_helena",
        name: "Juliana Ferraz",
        phone: "5511993401182",
        email: "ju.ferraz@email.com",
        cpf: "389.210.440-17",
        birth_date: "1991-09-29",
        stage: "confirmado",
        estimated_value_cents: 46000,
        source: "indicacao",
        utm_source: "indicacao",
        utm_campaign: "",
        allergies: "Nenhuma conhecida",
        medications: "Magnésio dimalato",
        blood_type: "AB+",
        chief_complaint: "Reorganização nutricional e avaliação de ferritina",
        last_visit_at: makeInstant(-95, 14, 0, now),
        created_days_ago: 100,
      },
      {
        id: "pat_06",
        clinic_id: "cli_helena",
        name: "Thiago Sampaio",
        phone: "5511964129905",
        email: "thiago.sampaio@email.com",
        cpf: "304.511.889-63",
        birth_date: "1986-05-14",
        stage: "avaliado",
        estimated_value_cents: 185000,
        source: "google",
        utm_source: "google",
        utm_campaign: "longevidade",
        allergies: "Nenhuma conhecida",
        medications: "Nenhum",
        blood_type: "A-",
        chief_complaint: "Fadiga crônica e exames alterados de colesterol",
        last_visit_at: makeInstant(-8, 16, 0, now),
        created_days_ago: 14,
      },
      {
        id: "pat_07",
        clinic_id: "cli_helena",
        name: "Renata Guimarães",
        phone: "5511985093341",
        email: "renata.guimaraes@email.com",
        cpf: "256.780.123-45",
        birth_date: "1984-12-08",
        stage: "retorno_vip",
        estimated_value_cents: 42000,
        source: "indicacao",
        utm_source: "indicacao",
        utm_campaign: "",
        allergies: "Penicilina",
        medications: "Vitamina B12 sublingual",
        blood_type: "A+",
        chief_complaint: "Revisão semestral de exames e longevidade",
        last_visit_at: makeInstant(-212, 10, 0, now),
        created_days_ago: 220,
      },
      {
        id: "pat_08",
        clinic_id: "cli_helena",
        name: "Marcos Vinícius Prado",
        phone: "5511971285590",
        email: "marcos.prado@email.com",
        cpf: "184.991.602-33",
        birth_date: "1975-08-19",
        stage: "retorno_vip",
        estimated_value_cents: 49000,
        source: "google",
        utm_source: "google",
        utm_campaign: "cardiologia-sp",
        allergies: "Nenhuma conhecida",
        medications: "Olmesartana 20mg",
        blood_type: "O+",
        chief_complaint: "Controle semestral de pressão arterial",
        last_visit_at: makeInstant(-198, 14, 30, now),
        created_days_ago: 210,
      },
      {
        id: "pat_09",
        clinic_id: "cli_helena",
        name: "Camila Rocha",
        phone: "5511998704123",
        email: "camila.rocha@email.com",
        cpf: "429.002.187-55",
        birth_date: "1995-03-04",
        stage: "agendado",
        estimated_value_cents: 42000,
        source: "instagram",
        utm_source: "instagram",
        utm_campaign: "reels-consulta",
        allergies: "Nenhuma conhecida",
        medications: "Nenhum",
        blood_type: "B-",
        chief_complaint: "Primeira consulta clínica e revisão de vitaminas",
        last_visit_at: null,
        created_days_ago: 1,
      },
      {
        id: "pat_10",
        clinic_id: "cli_helena",
        name: "André Luiz Silveira",
        phone: "5511984410922",
        email: "andre.silveira@email.com",
        cpf: "291.773.401-88",
        birth_date: "1981-06-27",
        stage: "lead_site",
        estimated_value_cents: 68000,
        source: "site",
        utm_source: "google",
        utm_campaign: "checkup-jardins",
        allergies: "",
        medications: "",
        blood_type: "",
        chief_complaint: "Interesse em Check-up Executivo para próxima semana",
        last_visit_at: null,
        created_days_ago: 1,
      },
      {
        id: "pat_11",
        clinic_id: "cli_helena",
        name: "Patrícia Nóbrega",
        phone: "5511991886634",
        email: "patricia.nobrega@email.com",
        cpf: "330.145.778-02",
        birth_date: "1988-10-12",
        stage: "lead_site",
        estimated_value_cents: 46000,
        source: "whatsapp",
        utm_source: "instagram",
        utm_campaign: "nutrologia",
        allergies: "",
        medications: "",
        blood_type: "",
        chief_complaint: "Dúvida sobre reembolso e Protocolo Metabólico",
        last_visit_at: null,
        created_days_ago: 2,
      },
      {
        id: "pat_12",
        clinic_id: "cli_helena",
        name: "Felipe Augusto Barros",
        phone: "5511979053118",
        email: "felipe.barros@email.com",
        cpf: "367.819.220-74",
        birth_date: "1990-01-25",
        stage: "confirmado",
        estimated_value_cents: 32000,
        source: "site",
        utm_source: "site",
        utm_campaign: "",
        allergies: "Lactose",
        medications: "Creatina 5g",
        blood_type: "O+",
        chief_complaint: "Bioimpedância e ajuste de plano alimentar para maratona",
        last_visit_at: makeInstant(-72, 16, 0, now),
        created_days_ago: 75,
      },
      {
        id: "pat_13",
        clinic_id: "cli_helena",
        name: "Luciana Costa Pinto",
        phone: "5511986642091",
        email: "luciana.costa@email.com",
        cpf: "274.510.903-19",
        birth_date: "1979-09-10",
        stage: "retorno_vip",
        estimated_value_cents: 46000,
        source: "indicacao",
        utm_source: "indicacao",
        utm_campaign: "",
        allergies: "Iodo",
        medications: "Ômega 3",
        blood_type: "A+",
        chief_complaint: "Acompanhamento metabólico trimestral",
        last_visit_at: makeInstant(-126, 9, 30, now),
        created_days_ago: 130,
      },
      {
        id: "pat_14",
        clinic_id: "cli_helena",
        name: "Diego Martins",
        phone: "5511994517720",
        email: "diego.martins@email.com",
        cpf: "402.318.554-60",
        birth_date: "1992-05-02",
        stage: "agendado",
        estimated_value_cents: 49000,
        source: "google",
        utm_source: "google",
        utm_campaign: "cardiologia-sp",
        allergies: "Nenhuma conhecida",
        medications: "Nenhum",
        blood_type: "A+",
        chief_complaint: "Palpitações leves após treino intenso",
        last_visit_at: null,
        created_days_ago: 1,
      },
      {
        id: "pat_od_01",
        clinic_id: "cli_odontoprime",
        name: "Gustavo Ferraz",
        phone: "5541998213304",
        email: "gustavo.ferraz@email.com",
        cpf: "088.412.900-21",
        birth_date: "1983-03-18",
        stage: "em_tratamento",
        estimated_value_cents: 480000,
        source: "google",
        utm_source: "google",
        utm_campaign: "implantes-batel",
        allergies: "Nenhuma conhecida",
        medications: "Nenhum",
        blood_type: "O+",
        chief_complaint: "Reabilitação com 2 implantes guiados",
        last_visit_at: makeInstant(-10, 10, 0, now),
        created_days_ago: 30,
      },
      {
        id: "pat_od_02",
        clinic_id: "cli_odontoprime",
        name: "Amanda Kowalski",
        phone: "5541991457780",
        email: "amanda.k@email.com",
        cpf: "094.228.510-77",
        birth_date: "1991-11-24",
        stage: "avaliado",
        estimated_value_cents: 620000,
        source: "instagram",
        utm_source: "instagram",
        utm_campaign: "lentes-curitiba",
        allergies: "Látex",
        medications: "Nenhum",
        blood_type: "A+",
        chief_complaint: "Planejamento de 6 lentes em porcelana",
        last_visit_at: makeInstant(-5, 14, 0, now),
        created_days_ago: 12,
      },
      {
        id: "pat_od_03",
        clinic_id: "cli_odontoprime",
        name: "Rodrigo Bittencourt",
        phone: "5541987336102",
        email: "rodrigo.b@email.com",
        cpf: "065.390.114-08",
        birth_date: "1987-07-09",
        stage: "confirmado",
        estimated_value_cents: 98000,
        source: "site",
        utm_source: "google",
        utm_campaign: "clareamento",
        allergies: "Nenhuma conhecida",
        medications: "Nenhum",
        blood_type: "B+",
        chief_complaint: "Clareamento a laser para casamento",
        last_visit_at: makeInstant(-40, 11, 0, now),
        created_days_ago: 45,
      },
      {
        id: "pat_od_04",
        clinic_id: "cli_odontoprime",
        name: "Larissa Ribas",
        phone: "5541996014429",
        email: "larissa.ribas@email.com",
        cpf: "102.884.219-40",
        birth_date: "1994-02-15",
        stage: "agendado",
        estimated_value_cents: 36000,
        source: "site",
        utm_source: "site",
        utm_campaign: "",
        allergies: "Nenhuma conhecida",
        medications: "Nenhum",
        blood_type: "O-",
        chief_complaint: "Profilaxia semestral e avaliação de sensibilidade",
        last_visit_at: null,
        created_days_ago: 2,
      },
      {
        id: "pat_od_05",
        clinic_id: "cli_odontoprime",
        name: "Sérgio Augusto Lima",
        phone: "5541984129901",
        email: "sergio.lima@email.com",
        cpf: "041.773.802-15",
        birth_date: "1974-09-30",
        stage: "retorno_vip",
        estimated_value_cents: 39000,
        source: "indicacao",
        utm_source: "indicacao",
        utm_campaign: "",
        allergies: "Nenhuma conhecida",
        medications: "AAS 100mg",
        blood_type: "A+",
        chief_complaint: "Manutenção semestral de implantes",
        last_visit_at: makeInstant(-205, 9, 0, now),
        created_days_ago: 210,
      },
      {
        id: "pat_od_06",
        clinic_id: "cli_odontoprime",
        name: "Bruna Tavares",
        phone: "5541992205813",
        email: "bruna.tavares@email.com",
        cpf: "118.490.332-69",
        birth_date: "1996-06-05",
        stage: "lead_site",
        estimated_value_cents: 25000,
        source: "instagram",
        utm_source: "instagram",
        utm_campaign: "avaliacao-3d",
        allergies: "",
        medications: "",
        blood_type: "",
        chief_complaint: "Quero agendar avaliação 3D para alinhamento e estética",
        last_visit_at: null,
        created_days_ago: 1,
      },
    ];

    const insertPatient = `
      INSERT INTO patients (
        id, clinic_id, name, phone, email, cpf, birth_date, stage,
        estimated_value_cents, source, utm_source, utm_campaign,
        allergies, medications, blood_type, chief_complaint,
        triage_json, tags_json, stage_history_json, notes, last_visit_at,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

    for (const p of patients) {
      const created = makeInstant(-p.created_days_ago, 10, 0, now);
      const history = JSON.stringify([
        { stage: p.stage, at: created, note: "Cadastro inicial no funil" },
      ]);
      const tags = JSON.stringify(
        p.stage === "retorno_vip"
          ? ["VIP", "Retorno Recorrente"]
          : p.allergies && p.allergies !== "Nenhuma conhecida"
            ? ["Alerta Alergia"]
            : ["Site Direto"],
      );
      await tx.run(insertPatient, [
        p.id, p.clinic_id, p.name, p.phone, p.email, p.cpf, p.birth_date, p.stage,
        p.estimated_value_cents, p.source, p.utm_source, p.utm_campaign,
        p.allergies, p.medications, p.blood_type, p.chief_complaint,
        JSON.stringify({}), tags, history, "", p.last_visit_at, created, nowIso
]);
    }

    const serviceMap = Object.fromEntries(services.map((s) => [s.id, s]));
    const profMap = Object.fromEntries(professionals.map((p) => [p.id, p]));

    const appointmentSpecs = [
      // HOJE — Clinica Helena Vilar
      {
        id: "apt_today_01",
        clinic_id: "cli_helena",
        patient_id: "pat_02",
        professional_id: "prof_rafael",
        service_id: "srv_cardiologia",
        kind: "consultation",
        dayOffset: 0,
        hh: 8,
        mm: 30,
        status: "completed",
        deposit_status: "paid",
        confirm_token: "cfm_helena_01",
        triage_token: "trg_helena_01",
        triage_done: true,
        complaint: "Retorno cardiológico e liberação para meia maratona",
      },
      {
        id: "apt_today_02",
        clinic_id: "cli_helena",
        patient_id: "pat_01",
        professional_id: "prof_helena",
        service_id: "srv_checkup_executivo",
        kind: "consultation",
        dayOffset: 0,
        hh: 9,
        mm: 30,
        status: "called",
        deposit_status: "paid",
        confirm_token: "cfm_helena_02",
        triage_token: "trg_helena_02",
        triage_done: true,
        complaint: "Check-up anual com ECG e revisão hormonal",
      },
      {
        id: "apt_today_03",
        clinic_id: "cli_helena",
        patient_id: "pat_05",
        professional_id: "prof_camila",
        service_id: "srv_protocolo_metabolico",
        kind: "consultation",
        dayOffset: 0,
        hh: 10,
        mm: 0,
        status: "waiting",
        deposit_status: "paid",
        confirm_token: "cfm_helena_03",
        triage_token: "trg_helena_03",
        triage_done: true,
        complaint: "Ajuste de protocolo metabólico e ferritina",
      },
      {
        id: "apt_today_04",
        clinic_id: "cli_helena",
        patient_id: "pat_12",
        professional_id: "prof_camila",
        service_id: "srv_bioimpedancia",
        kind: "consultation",
        dayOffset: 0,
        hh: 11,
        mm: 0,
        status: "waiting",
        deposit_status: "paid",
        confirm_token: "cfm_helena_04",
        triage_token: "trg_helena_04",
        triage_done: false,
        complaint: "Bioimpedância para ciclo de maratona",
      },
      {
        id: "apt_today_block",
        clinic_id: "cli_helena",
        patient_id: null,
        professional_id: "prof_helena",
        service_id: null,
        kind: "block",
        title: "Almoço / Discussão de Casos",
        dayOffset: 0,
        hh: 12,
        mm: 0,
        duration_override: 60,
        status: "blocked",
        deposit_status: "none",
        confirm_token: null,
        triage_token: null,
      },
      {
        id: "apt_today_05",
        clinic_id: "cli_helena",
        patient_id: "pat_04",
        professional_id: "prof_helena",
        service_id: "srv_checkup_executivo",
        kind: "consultation",
        dayOffset: 0,
        hh: 14,
        mm: 0,
        status: "scheduled",
        deposit_status: "pending",
        confirm_token: "cfm_helena_05",
        triage_token: "trg_helena_05",
        triage_done: false,
        complaint: "Check-up executivo anual",
      },
      {
        id: "apt_today_06",
        clinic_id: "cli_helena",
        patient_id: "pat_09",
        professional_id: "prof_helena",
        service_id: "srv_consulta_clinica",
        kind: "consultation",
        dayOffset: 0,
        hh: 15,
        mm: 30,
        status: "scheduled",
        deposit_status: "pending",
        confirm_token: "cfm_helena_06",
        triage_token: "trg_helena_06",
        triage_done: false,
        complaint: "Primeira consulta clínica",
      },
      {
        id: "apt_today_07",
        clinic_id: "cli_helena",
        patient_id: "pat_03",
        professional_id: "prof_helena",
        service_id: "srv_retorno_exames",
        kind: "return",
        dayOffset: 0,
        hh: 17,
        mm: 0,
        status: "confirmed",
        deposit_status: "paid",
        confirm_token: "cfm_helena_07",
        triage_token: "trg_helena_07",
        triage_done: true,
        complaint: "Leitura de exames e decisão do plano trimestral",
      },

      // AMANHA — Clinica Helena Vilar
      {
        id: "apt_tmrw_01",
        clinic_id: "cli_helena",
        patient_id: "pat_14",
        professional_id: "prof_rafael",
        service_id: "srv_cardiologia",
        kind: "consultation",
        dayOffset: 1,
        hh: 9,
        mm: 0,
        status: "scheduled",
        deposit_status: "pending",
        confirm_token: "cfm_helena_08",
        triage_token: "trg_helena_08",
        triage_done: false,
        complaint: "Palpitações leves pós-treino",
      },
      {
        id: "apt_tmrw_02",
        clinic_id: "cli_helena",
        patient_id: "pat_06",
        professional_id: "prof_helena",
        service_id: "srv_consulta_clinica",
        kind: "consultation",
        dayOffset: 1,
        hh: 10,
        mm: 30,
        status: "confirmed",
        deposit_status: "paid",
        confirm_token: "cfm_helena_09",
        triage_token: "trg_helena_09",
        triage_done: true,
        complaint: "Acompanhamento de colesterol e sono",
      },
      {
        id: "apt_tmrw_03",
        clinic_id: "cli_helena",
        patient_id: "pat_10",
        professional_id: "prof_helena",
        service_id: "srv_checkup_executivo",
        kind: "consultation",
        dayOffset: 1,
        hh: 14,
        mm: 30,
        status: "scheduled",
        deposit_status: "pending",
        confirm_token: "cfm_helena_10",
        triage_token: "trg_helena_10",
        triage_done: false,
        complaint: "Check-up executivo completo",
      },

      // HISTORICO ULTIMOS 13 DIAS
      { id: "apt_past_01", clinic_id: "cli_helena", patient_id: "pat_01", professional_id: "prof_helena", service_id: "srv_consulta_clinica", kind: "consultation", dayOffset: -1, hh: 9, mm: 0, status: "completed", deposit_status: "paid", confirm_token: "cfm_p01", triage_token: "trg_p01" },
      { id: "apt_past_02", clinic_id: "cli_helena", patient_id: "pat_05", professional_id: "prof_camila", service_id: "srv_protocolo_metabolico", kind: "consultation", dayOffset: -1, hh: 14, mm: 0, status: "completed", deposit_status: "paid", confirm_token: "cfm_p02", triage_token: "trg_p02" },
      { id: "apt_past_03", clinic_id: "cli_helena", patient_id: "pat_02", professional_id: "prof_rafael", service_id: "srv_cardiologia", kind: "consultation", dayOffset: -2, hh: 10, mm: 0, status: "completed", deposit_status: "paid", confirm_token: "cfm_p03", triage_token: "trg_p03" },
      { id: "apt_past_04", clinic_id: "cli_helena", patient_id: "pat_12", professional_id: "prof_camila", service_id: "srv_bioimpedancia", kind: "consultation", dayOffset: -3, hh: 16, mm: 0, status: "completed", deposit_status: "paid", confirm_token: "cfm_p04", triage_token: "trg_p04" },
      { id: "apt_past_05", clinic_id: "cli_helena", patient_id: "pat_04", professional_id: "prof_helena", service_id: "srv_consulta_clinica", kind: "consultation", dayOffset: -4, hh: 11, mm: 0, status: "no_show", deposit_status: "none", confirm_token: "cfm_p05", triage_token: "trg_p05" },
      { id: "apt_past_06", clinic_id: "cli_helena", patient_id: "pat_03", professional_id: "prof_helena", service_id: "srv_checkup_executivo", kind: "consultation", dayOffset: -6, hh: 11, mm: 0, status: "completed", deposit_status: "paid", confirm_token: "cfm_p06", triage_token: "trg_p06" },
      { id: "apt_past_07", clinic_id: "cli_helena", patient_id: "pat_06", professional_id: "prof_helena", service_id: "srv_consulta_clinica", kind: "consultation", dayOffset: -8, hh: 16, mm: 0, status: "completed", deposit_status: "paid", confirm_token: "cfm_p07", triage_token: "trg_p07" },
      { id: "apt_past_08", clinic_id: "cli_helena", patient_id: "pat_02", professional_id: "prof_rafael", service_id: "srv_checkup_executivo", kind: "consultation", dayOffset: -10, hh: 9, mm: 0, status: "completed", deposit_status: "paid", confirm_token: "cfm_p08", triage_token: "trg_p08" },
      { id: "apt_past_09", clinic_id: "cli_helena", patient_id: "pat_09", professional_id: "prof_camila", service_id: "srv_bioimpedancia", kind: "consultation", dayOffset: -11, hh: 15, mm: 0, status: "no_show", deposit_status: "none", confirm_token: "cfm_p09", triage_token: "trg_p09" },
      { id: "apt_past_10", clinic_id: "cli_helena", patient_id: "pat_05", professional_id: "prof_helena", service_id: "srv_consulta_clinica", kind: "consultation", dayOffset: -12, hh: 10, mm: 0, status: "completed", deposit_status: "paid", confirm_token: "cfm_p10", triage_token: "trg_p10" },
      // Historico antigo para vincular servico de retorno vencido aos pacientes VIP
      { id: "apt_ret_01", clinic_id: "cli_helena", patient_id: "pat_07", professional_id: "prof_helena", service_id: "srv_consulta_clinica", kind: "consultation", dayOffset: -212, hh: 10, mm: 0, status: "completed", deposit_status: "paid", confirm_token: "cfm_r01", triage_token: "trg_r01" },
      { id: "apt_ret_02", clinic_id: "cli_helena", patient_id: "pat_08", professional_id: "prof_rafael", service_id: "srv_cardiologia", kind: "consultation", dayOffset: -198, hh: 14, mm: 30, status: "completed", deposit_status: "paid", confirm_token: "cfm_r02", triage_token: "trg_r02" },
      { id: "apt_ret_03", clinic_id: "cli_helena", patient_id: "pat_13", professional_id: "prof_camila", service_id: "srv_protocolo_metabolico", kind: "consultation", dayOffset: -126, hh: 9, mm: 30, status: "completed", deposit_status: "paid", confirm_token: "cfm_r03", triage_token: "trg_r03" },

      // CLINICA 2 — Instituto OdontoPrime
      {
        id: "apt_od_01",
        clinic_id: "cli_odontoprime",
        patient_id: "pat_od_01",
        professional_id: "prof_bruno",
        service_id: "srv_odonto_implante",
        kind: "consultation",
        dayOffset: 0,
        hh: 9,
        mm: 30,
        status: "called",
        deposit_status: "paid",
        confirm_token: "cfm_od_01",
        triage_token: "trg_od_01",
        triage_done: true,
        complaint: "Controle de cicatrização do implante",
      },
      {
        id: "apt_od_02",
        clinic_id: "cli_odontoprime",
        patient_id: "pat_od_03",
        professional_id: "prof_larissa",
        service_id: "srv_odonto_clareamento",
        kind: "consultation",
        dayOffset: 0,
        hh: 11,
        mm: 0,
        status: "waiting",
        deposit_status: "paid",
        confirm_token: "cfm_od_02",
        triage_token: "trg_od_02",
        triage_done: true,
        complaint: "Sessão de clareamento a laser",
      },
      {
        id: "apt_od_03",
        clinic_id: "cli_odontoprime",
        patient_id: "pat_od_04",
        professional_id: "prof_larissa",
        service_id: "srv_odonto_profilaxia",
        kind: "consultation",
        dayOffset: 0,
        hh: 15,
        mm: 0,
        status: "scheduled",
        deposit_status: "pending",
        confirm_token: "cfm_od_03",
        triage_token: "trg_od_03",
        triage_done: false,
        complaint: "Profilaxia semestral",
      },
      {
        id: "apt_od_04",
        clinic_id: "cli_odontoprime",
        patient_id: "pat_od_02",
        professional_id: "prof_larissa",
        service_id: "srv_odonto_lentes",
        kind: "consultation",
        dayOffset: -5,
        hh: 14,
        mm: 0,
        status: "completed",
        deposit_status: "paid",
        confirm_token: "cfm_od_04",
        triage_token: "trg_od_04",
        triage_done: true,
        complaint: "Escaneamento para mockup de lentes",
      },
      {
        id: "apt_od_ret_01",
        clinic_id: "cli_odontoprime",
        patient_id: "pat_od_05",
        professional_id: "prof_bruno",
        service_id: "srv_odonto_implante",
        kind: "consultation",
        dayOffset: -205,
        hh: 9,
        mm: 0,
        status: "completed",
        deposit_status: "paid",
        confirm_token: "cfm_od_r01",
        triage_token: "trg_od_r01",
      },
    ];

    const insertAppointment = `
      INSERT INTO appointments (
        id, clinic_id, patient_id, professional_id, service_id, kind, title,
        starts_at, ends_at, duration_min, status, price_cents, deposit_cents,
        deposit_status, deposit_paid_at, pix_txid, pix_payload,
        confirm_token, triage_token, triage_completed_at, confirmed_at,
        checked_in_at, called_at, called_room, chief_complaint, channel, notes,
        created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )
    `;

    for (const a of appointmentSpecs) {
      const clinic = clinicMap[a.clinic_id];
      const srv = a.service_id ? serviceMap[a.service_id] : null;
      const prof = profMap[a.professional_id];
      const duration = a.duration_override || (srv ? srv.duration_min : 45);
      const startsAt = makeDateOffset(a.dayOffset, a.hh, a.mm, now);
      const endsAt = addMinutesIso(startsAt, duration);
      const priceCents = srv ? srv.price_cents : 0;
      const depositCents = a.kind === "block" ? 0 : srv ? srv.deposit_cents : 0;
      const pix =
        depositCents > 0
          ? buildPix(
              clinic,
              depositCents,
              `PLS${a.id.replace(/[^a-zA-Z0-9]/g, "").toUpperCase()}`,
              `Sinal ${srv ? srv.name : "Consulta"}`,
            )
          : { txid: "", payload: "" };

      const paidAt = a.deposit_status === "paid" ? makeInstant(a.dayOffset - 1, 14, 20, now) : null;
      const confirmedAt = ["confirmed", "waiting", "called", "in_progress", "completed"].includes(a.status)
        ? makeInstant(a.dayOffset - 1, 15, 0, now)
        : null;
      const checkedInAt = ["waiting", "called", "in_progress", "completed"].includes(a.status)
        ? makeInstant(a.dayOffset, a.hh, Math.max(0, a.mm - 10), now)
        : null;
      const calledAt = ["called", "in_progress", "completed"].includes(a.status)
        ? makeInstant(a.dayOffset, a.hh, a.mm, now)
        : null;
      const triageCompletedAt = a.triage_done ? makeInstant(a.dayOffset - 1, 18, 10, now) : null;

      await tx.run(insertAppointment, [
        a.id,
        a.clinic_id,
        a.patient_id,
        a.professional_id,
        a.service_id,
        a.kind,
        a.title || (srv ? srv.name : "Bloqueio"),
        startsAt,
        endsAt,
        duration,
        a.status,
        priceCents,
        depositCents,
        a.deposit_status,
        paidAt,
        pix.txid,
        pix.payload,
        a.confirm_token,
        a.triage_token,
        triageCompletedAt,
        confirmedAt,
        checkedInAt,
        calledAt,
        calledAt ? prof.room_name : "",
        a.complaint || "",
        "site",
        "",
        makeInstant(a.dayOffset - 2, 11, 0, now),
        nowIso
]);
    }

    const clinicalNotes = [
      {
        id: "note_01",
        clinic_id: "cli_helena",
        patient_id: "pat_01",
        appointment_id: "apt_past_01",
        professional_id: "prof_helena",
        author_name: "Dra. Helena Vilar",
        note_type: "evolution",
        title: "Evolução Clínica · Check-up Metabólico",
        subjective: "Refere fadiga vespertina há 3 meses, sono fragmentado 2x/semana. Uso regular de levotiroxina 50mcg.",
        objective: "PA 118x74 mmHg · FC 68 bpm · IMC 22.8 · Sem alterações à ausculta cardiopulmonar.",
        assessment: "Hipotireoidismo compensado em revisão; provável insuficiência de ferritina e vitamina D.",
        plan: "Solicitado painel completo (TSH, T4L, Ferritina, Vit D, B12, Insulina basal). Retorno em 30 dias com ECG.",
        content: "Paciente orientada sobre higiene do sono e janela proteica no café da manhã. Alerta de alergia a Dipirona mantido em destaque.",
        dayOffset: -1,
      },
      {
        id: "note_02",
        clinic_id: "cli_helena",
        patient_id: "pat_02",
        appointment_id: "apt_today_01",
        professional_id: "prof_rafael",
        author_name: "Dr. Rafael Nogueira",
        note_type: "prescription",
        title: "Orientações & Liberação para Corrida",
        subjective: "Assintomático para esforço moderado/intenso. Pressão domiciliar média 122x78 mmHg.",
        objective: "ECG em repouso: ritmo sinusal normal, sem sobrecarga ventricular. FC repouso 58 bpm.",
        assessment: "Hipertensão estágio 1 bem controlada com Losartana 50mg.",
        plan: "Manter Losartana 50mg 1x/dia. Liberado para planilha de meia maratona com monitoramento de FC zona 2-4. Retorno em 6 meses.",
        content: "Uso contínuo: Losartana Potássica 50mg — tomar 1 comprimido ao dia pela manhã. Hidratação com eletrólitos em treinos acima de 60 minutos.",
        dayOffset: 0,
      },
      {
        id: "note_03",
        clinic_id: "cli_helena",
        patient_id: "pat_03",
        appointment_id: "apt_past_06",
        professional_id: "prof_helena",
        author_name: "Dra. Helena Vilar",
        note_type: "evolution",
        title: "Avaliação Inicial · Protocolo Metabólico 90 Dias",
        subjective: "Queixa de queda capilar difusa e ganho de 4kg nos últimos 8 meses apesar de treinar 3x/semana.",
        objective: "Bioimpedância: massa muscular adequada, gordura visceral nível 8. HOMA-IR 2.9.",
        assessment: "Resistência insulínica inicial associada a déficit de ferritina (22 ng/mL).",
        plan: "Proposto Programa Metabólico Trimestral com 3 consultas, bioimpedância mensal e suplementação orientada.",
        content: "Proposta digital enviada pelo link /p/prop_beatriz_90d para aprovação da paciente.",
        dayOffset: -6,
      },
      {
        id: "note_04",
        clinic_id: "cli_odontoprime",
        patient_id: "pat_od_01",
        appointment_id: "apt_od_01",
        professional_id: "prof_bruno",
        author_name: "Dr. Bruno Alencar",
        note_type: "evolution",
        title: "Pós-operatório 10 dias · Implante Guiado",
        subjective: "Sem dor, sem edema, alimentação pastosa confortável.",
        objective: "Mucosa íntegra, sutura limpa e estável na região 36 e 37.",
        assessment: "Cicatrização excelente dentro do esperado.",
        plan: "Remoção de sutura hoje e moldagem digital definitiva em 60 dias.",
        content: "Manter higiene com escova ultramacia e enxaguante sem álcool por mais 7 dias.",
        dayOffset: 0,
      },
    ];

    const insertNote = `
      INSERT INTO clinical_notes (
        id, clinic_id, patient_id, appointment_id, professional_id, author_name,
        note_type, title, subjective, objective, assessment, plan, content, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

    for (const n of clinicalNotes) {
      await tx.run(insertNote, [
        n.id, n.clinic_id, n.patient_id, n.appointment_id, n.professional_id,
        n.author_name, n.note_type, n.title, n.subjective, n.objective,
        n.assessment, n.plan, n.content, makeInstant(n.dayOffset, 11, 30, now)
]);
    }

    const proposalSpecs = [
      {
        id: "prop_01",
        clinic_id: "cli_helena",
        patient_id: "pat_03",
        professional_id: "prof_helena",
        token: "prop_beatriz_90d",
        title: "Programa Metabólico & Energia 90 Dias",
        summary:
          "Acompanhamento completo por 3 meses para normalizar insulina, recuperar ferritina e reduzir gordura visceral com suporte entre consultas.",
        items: [
          { name: "3 Consultas Médicas & Nutrológicas (Mês 1, 2 e 3)", description: "Revisão de exames e ajuste de protocolo", qty: 3, unit_cents: 45000 },
          { name: "3 Bioimpedâncias Segmentares", description: "Mapa completo de massa magra e gordura visceral", qty: 3, unit_cents: 18000 },
          { name: "Plano Alimentar + Suplementação Sob Medida", description: "Cardápio prático de rotina e reposição de ferritina", qty: 1, unit_cents: 45000 },
          { name: "Canal Direto de Ajustes por 90 Dias (Bônus)", description: "Suporte clínico semanal para dúvidas de exames", qty: 1, unit_cents: 0 },
        ],
        total_cents: 234000,
        discount_cents: 19000,
        final_cents: 215000,
        deposit_cents: 35000,
        installments_label: "Até 6x de R$ 358,33 sem juros ou 10% à vista no Pix",
        guarantee_text: "Retorno extra de recalibração incluso em 90 dias sem custo adicional caso qualquer marcador siga fora da meta.",
        status: "viewed",
        sent_days_ago: 5,
        viewed_days_ago: 4,
        accepted_days_ago: null,
      },
      {
        id: "prop_02",
        clinic_id: "cli_helena",
        patient_id: "pat_06",
        professional_id: "prof_helena",
        token: "prop_thiago_longevidade",
        title: "Protocolo Longevidade & Performance Executiva",
        summary:
          "Mapa cardiometabólico completo para reverter fadiga crônica, otimizar sono profundo e baixar colesterol LDL sem dietas radicais.",
        items: [
          { name: "Check-up Executivo + ECG + Bioimpedância", description: "Avaliação completa em consultório", qty: 1, unit_cents: 68000 },
          { name: "2 Consultas de Acompanhamento (45d e 90d)", description: "Ajuste fino baseado nos novos marcadores", qty: 2, unit_cents: 42000 },
          { name: "Protocolo Sono, Estresse & Suplementação", description: "Guia personalizado de rotina executiva", qty: 1, unit_cents: 48000 },
        ],
        total_cents: 200000,
        discount_cents: 15000,
        final_cents: 185000,
        deposit_cents: 30000,
        installments_label: "Até 5x de R$ 370,00 sem juros ou R$ 1.665 no Pix",
        guarantee_text: "Acompanhamento de retorno incluso por 90 dias com revisão gratuita de exames.",
        status: "sent",
        sent_days_ago: 7,
        viewed_days_ago: null,
        accepted_days_ago: null,
      },
      {
        id: "prop_03",
        clinic_id: "cli_helena",
        patient_id: "pat_02",
        professional_id: "prof_rafael",
        token: "prop_ricardo_cardio",
        title: "Acompanhamento Cardiológico Semestral",
        summary: "Blindagem cardiovascular com ECG seriado, ajuste de pressão e liberação segura para provas de endurance.",
        items: [
          { name: "3 Consultas Cardiológicas + ECG", description: "Acompanhamento bimestral", qty: 3, unit_cents: 49000 },
          { name: "Plano Nutrológico Esportivo", description: "Estratégia de eletrólitos e recuperação", qty: 2, unit_cents: 46500 },
        ],
        total_cents: 240000,
        discount_cents: 0,
        final_cents: 240000,
        deposit_cents: 40000,
        installments_label: "6x de R$ 400,00 sem juros",
        guarantee_text: "Laudo esportivo e ajustes entre provas inclusos durante todo o semestre.",
        status: "accepted",
        sent_days_ago: 12,
        viewed_days_ago: 11,
        accepted_days_ago: 10,
      },
      {
        id: "prop_04",
        clinic_id: "cli_odontoprime",
        patient_id: "pat_od_02",
        professional_id: "prof_larissa",
        token: "prop_amanda_lentes",
        title: "Reabilitação Estética · 6 Lentes em Porcelana",
        summary: "Planejamento 3D, mockup aprovado em boca, clareamento prévio e instalação de 6 lentes ultrafinas com acabamento natural.",
        items: [
          { name: "Escaneamento 3D + Mockup em Boca", description: "Visualize o resultado antes de iniciar", qty: 1, unit_cents: 45000 },
          { name: "Clareamento Laser Prévio", description: "Uniformização de cor dos dentes inferiores", qty: 1, unit_cents: 98000 },
          { name: "6 Lentes de Contato em Porcelana E-Max", description: "Laboratório master com garantia estética", qty: 6, unit_cents: 86000 },
        ],
        total_cents: 659000,
        discount_cents: 39000,
        final_cents: 620000,
        deposit_cents: 60000,
        installments_label: "Até 10x de R$ 620,00 sem juros ou 10% à vista no Pix",
        guarantee_text: "Placa miorelaxante protetora e primeira manutenção semestral inclusas.",
        status: "viewed",
        sent_days_ago: 5,
        viewed_days_ago: 4,
        accepted_days_ago: null,
      },
    ];

    const insertProposal = `
      INSERT INTO proposals (
        id, clinic_id, patient_id, professional_id, token, title, summary,
        items_json, total_cents, discount_cents, final_cents, deposit_cents,
        installments_label, guarantee_text, status, pix_txid, pix_payload,
        valid_until, sent_at, viewed_at, accepted_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

    for (const pr of proposalSpecs) {
      const clinic = clinicMap[pr.clinic_id];
      const pix = buildPix(
        clinic,
        pr.deposit_cents,
        `PROP${pr.id.replace(/[^a-zA-Z0-9]/g, "").toUpperCase()}`,
        `Sinal ${pr.title}`,
      );
      const sentAt = makeInstant(-pr.sent_days_ago, 15, 0, now);
      const viewedAt = pr.viewed_days_ago != null ? makeInstant(-pr.viewed_days_ago, 19, 15, now) : null;
      const acceptedAt = pr.accepted_days_ago != null ? makeInstant(-pr.accepted_days_ago, 10, 40, now) : null;
      const validUntil = makeDateOnly(10, now);

      await tx.run(insertProposal, [
        pr.id, pr.clinic_id, pr.patient_id, pr.professional_id, pr.token,
        pr.title, pr.summary, JSON.stringify(pr.items),
        pr.total_cents, pr.discount_cents, pr.final_cents, pr.deposit_cents,
        pr.installments_label, pr.guarantee_text, pr.status, pix.txid, pix.payload,
        validUntil, sentAt, viewedAt, acceptedAt, sentAt, nowIso
]);
    }

    const txSpecs = [
      { id: "tx_01", clinic_id: "cli_helena", patient_id: "pat_01", appointment_id: "apt_today_02", proposal_id: null, professional_id: "prof_helena", type: "income", category: "sinal_pix", description: "Sinal Pix · Check-up Executivo (Mariana Albuquerque)", amount_cents: 15000, method: "pix", status: "paid", dayOffset: 0 },
      { id: "tx_02", clinic_id: "cli_helena", patient_id: "pat_05", appointment_id: "apt_today_03", proposal_id: null, professional_id: "prof_camila", type: "income", category: "sinal_pix", description: "Sinal Pix · Protocolo Metabólico (Juliana Ferraz)", amount_cents: 10000, method: "pix", status: "paid", dayOffset: 0 },
      { id: "tx_03", clinic_id: "cli_helena", patient_id: "pat_02", appointment_id: "apt_today_01", proposal_id: null, professional_id: "prof_rafael", type: "income", category: "consulta", description: "Saldo Consulta Cardiológica (Ricardo Peixoto)", amount_cents: 49000, method: "pix", status: "paid", dayOffset: 0 },
      { id: "tx_04", clinic_id: "cli_helena", patient_id: "pat_12", appointment_id: "apt_today_04", proposal_id: null, professional_id: "prof_camila", type: "income", category: "sinal_pix", description: "Sinal Pix · Bioimpedância (Felipe Barros)", amount_cents: 8000, method: "pix", status: "paid", dayOffset: 0 },
      { id: "tx_05", clinic_id: "cli_helena", patient_id: "pat_04", appointment_id: "apt_today_05", proposal_id: null, professional_id: "prof_helena", type: "income", category: "sinal_pix", description: "Sinal Pix Pendente · Check-up (Carlos Eduardo Menezes)", amount_cents: 15000, method: "pix", status: "pending", dayOffset: 0 },
      { id: "tx_06", clinic_id: "cli_helena", patient_id: "pat_09", appointment_id: "apt_today_06", proposal_id: null, professional_id: "prof_helena", type: "income", category: "sinal_pix", description: "Sinal Pix Pendente · Consulta Clínica (Camila Rocha)", amount_cents: 9000, method: "pix", status: "pending", dayOffset: 0 },
      { id: "tx_07", clinic_id: "cli_helena", patient_id: "pat_14", appointment_id: "apt_tmrw_01", proposal_id: null, professional_id: "prof_rafael", type: "income", category: "sinal_pix", description: "Sinal Pix Pendente · Cardiologia (Diego Martins)", amount_cents: 11000, method: "pix", status: "pending", dayOffset: 1 },
      { id: "tx_08", clinic_id: "cli_helena", patient_id: "pat_02", appointment_id: null, proposal_id: "prop_03", professional_id: "prof_rafael", type: "income", category: "plano", description: "Entrada Plano Cardiológico Semestral (Ricardo Peixoto)", amount_cents: 80000, method: "pix", status: "paid", dayOffset: -10 },
      { id: "tx_09", clinic_id: "cli_helena", patient_id: "pat_03", appointment_id: "apt_past_06", proposal_id: null, professional_id: "prof_helena", type: "income", category: "consulta", description: "Check-up Executivo (Beatriz Vasconcelos)", amount_cents: 68000, method: "cartao_credito", status: "paid", dayOffset: -6 },
      { id: "tx_10", clinic_id: "cli_helena", patient_id: "pat_06", appointment_id: "apt_past_07", proposal_id: null, professional_id: "prof_helena", type: "income", category: "consulta", description: "Consulta Clínica Completa (Thiago Sampaio)", amount_cents: 42000, method: "pix", status: "paid", dayOffset: -8 },
      { id: "tx_11", clinic_id: "cli_helena", patient_id: "pat_05", appointment_id: "apt_past_02", proposal_id: null, professional_id: "prof_camila", type: "income", category: "consulta", description: "Protocolo Metabólico (Juliana Ferraz)", amount_cents: 46000, method: "pix", status: "paid", dayOffset: -1 },
      { id: "tx_12", clinic_id: "cli_helena", patient_id: "pat_02", appointment_id: null, proposal_id: "prop_03", professional_id: "prof_rafael", type: "income", category: "plano", description: "Parcela 2/4 · Plano Cardiológico (Ricardo Peixoto)", amount_cents: 40000, method: "cartao_credito", status: "pending", dayOffset: 15 },
      { id: "tx_13", clinic_id: "cli_helena", patient_id: "pat_02", appointment_id: null, proposal_id: "prop_03", professional_id: "prof_rafael", type: "income", category: "plano", description: "Parcela 3/4 · Plano Cardiológico (Ricardo Peixoto)", amount_cents: 40000, method: "cartao_credito", status: "pending", dayOffset: 45 },
      { id: "tx_14", clinic_id: "cli_helena", patient_id: null, appointment_id: null, proposal_id: null, professional_id: null, type: "expense", category: "aluguel", description: "Aluguel e Condomínio · Conj. 82 Jardins", amount_cents: 420000, method: "transferencia", status: "paid", dayOffset: -5 },
      { id: "tx_15", clinic_id: "cli_helena", patient_id: null, appointment_id: null, proposal_id: null, professional_id: null, type: "expense", category: "insumos", description: "Insumos clínicos, eletrodos ECG e esterilização", amount_cents: 78000, method: "pix", status: "paid", dayOffset: -3 },
      { id: "tx_16", clinic_id: "cli_helena", patient_id: null, appointment_id: null, proposal_id: null, professional_id: null, type: "expense", category: "marketing", description: "Google Ads · Campanha Check-up Jardins", amount_cents: 120000, method: "cartao_credito", status: "paid", dayOffset: -2 },
      { id: "tx_od_01", clinic_id: "cli_odontoprime", patient_id: "pat_od_01", appointment_id: "apt_od_01", proposal_id: null, professional_id: "prof_bruno", type: "income", category: "plano", description: "Parcela Implante Guiado (Gustavo Ferraz)", amount_cents: 160000, method: "pix", status: "paid", dayOffset: -4 },
      { id: "tx_od_02", clinic_id: "cli_odontoprime", patient_id: "pat_od_03", appointment_id: "apt_od_02", proposal_id: null, professional_id: "prof_larissa", type: "income", category: "sinal_pix", description: "Sinal Pix · Clareamento Laser (Rodrigo Bittencourt)", amount_cents: 20000, method: "pix", status: "paid", dayOffset: 0 },
      { id: "tx_od_03", clinic_id: "cli_odontoprime", patient_id: "pat_od_04", appointment_id: "apt_od_03", proposal_id: null, professional_id: "prof_larissa", type: "income", category: "sinal_pix", description: "Sinal Pix Pendente · Profilaxia (Larissa Ribas)", amount_cents: 9000, method: "pix", status: "pending", dayOffset: 0 },
    ];

    const insertTx = `
      INSERT INTO transactions (
        id, clinic_id, patient_id, appointment_id, proposal_id, professional_id,
        type, category, description, amount_cents, method, status,
        pix_txid, pix_payload, due_date, paid_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

    for (const t of txSpecs) {
      const clinic = clinicMap[t.clinic_id];
      const pix =
        t.type === "income" && t.method === "pix"
          ? buildPix(clinic, t.amount_cents, `TX${t.id.replace(/[^a-zA-Z0-9]/g, "").toUpperCase()}`, t.description.slice(0, 32))
          : { txid: "", payload: "" };
      const dueDate = makeDateOnly(t.dayOffset, now);
      const paidAt = t.status === "paid" ? makeInstant(t.dayOffset, 12, 15, now) : null;
      await tx.run(insertTx, [
        t.id, t.clinic_id, t.patient_id, t.appointment_id, t.proposal_id, t.professional_id,
        t.type, t.category, t.description, t.amount_cents, t.method, t.status,
        pix.txid, pix.payload, dueDate, paidAt, makeInstant(t.dayOffset - 1, 10, 0, now)
]);
    }

    await seedHistoricoFinanceiro(tx, now);

    const insertRecovery = `
      INSERT INTO recovery_actions (
        id, clinic_id, patient_id, appointment_id, proposal_id, queue_type, status,
        potential_cents, recovered_cents, script_used, channel, notes, created_at, resolved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

    await tx.run(insertRecovery, [
      "rec_01", "cli_helena", "pat_02", null, "prop_03", "stalled_proposal", "recovered",
      240000, 240000, "Resgate de Proposta · Garantia de Retorno", "whatsapp",
      "Paciente fechou plano cardiológico semestral após envio do link direto com Pix.",
      makeInstant(-11, 16, 0, now), makeInstant(-10, 10, 40, now)
]);
    await tx.run(insertRecovery, [
      "rec_02", "cli_helena", "pat_01", "apt_today_02", null, "anti_noshow", "recovered",
      68000, 68000, "Confirmação 1-Clique + Sinal Pix", "whatsapp",
      "Confirmou presença e quitou sinal de R$ 150 em 4 minutos.",
      makeInstant(-1, 14, 0, now), makeInstant(-1, 14, 20, now)
]);

    await tx.run(`
      INSERT INTO webhooks (id, clinic_id, name, url, secret, events_json, active, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?)
    `, [
      "whk_zapflow_demo",
      "cli_helena",
      "ZapFlow · Confirmação WhatsApp Automática",
      "http://127.0.0.1:3000/api/webhooks/pulso",
      "whsec_pulso_demo_local",
      JSON.stringify(["appointment.created", "appointment.confirmed", "pix.paid", "proposal.accepted"]),
      nowIso
]);

    await tx.run(`
      INSERT INTO webhook_logs (
        id, webhook_id, clinic_id, event, status_code, ok, duration_ms,
        request_body, response_body, error_message, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      "wlog_demo_01",
      "whk_zapflow_demo",
      "cli_helena",
      "appointment.confirmed",
      200,
      1,
      42,
      JSON.stringify({ event: "appointment.confirmed", clinic: "dra-helena-vilar", patient: "Mariana Albuquerque" }),
      JSON.stringify({ received: true }),
      "",
      makeInstant(-1, 15, 1, now)
]);

    // Revisao M11 (dados I-1): a chave demo (valor publico, leitura e escrita) so com o demo ligado.
    if (withDemoUser) await tx.run(`
      INSERT INTO api_keys (id, clinic_id, name, key_prefix, key_hash, scopes_json, active, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?)
    `, [
      "key_demo_01",
      "cli_helena",
      "Integração n8n / ZapFlow (Demo)",
      "pls_live_demo",
      hashSecret(DEMO_API_KEY),
      JSON.stringify(["read", "write"]),
      nowIso
]);

    // Clinicas de exemplo marcadas como tal e com o primeiro acesso feito (o assistente nao
    // aparece para elas).
    const ids = clinics.map((c) => c.id);
    await tx.run(
      `UPDATE clinics SET exemplo = CASE WHEN id IN ('cli_helena', 'cli_odontoprime') THEN 1 ELSE exemplo END,
         onboarding_done_at = COALESCE(onboarding_done_at, created_at)
       WHERE id IN (${ids.map(() => "?").join(", ")})`,
      ids,
    );

    return {
      seeded: true,
      counts: {
        clinics: clinics.length,
        professionals: professionals.length,
        services: services.length,
        patients: patients.length,
        appointments: appointmentSpecs.length,
        clinical_notes: clinicalNotes.length,
        proposals: proposalSpecs.length,
        transactions: txSpecs.length,
      },
    };
  });
}

const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isDirectRun) {
  const force = process.argv.includes("--force");
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL nao definida (ex.: postgres://pulso:pulso@127.0.0.1:5434/pulso)");
    process.exit(1);
  }
  const { createPgDb } = await import("./data/pg.mjs");
  const { migrate } = await import("./migrate.mjs");
  const db = createPgDb(process.env.DATABASE_URL, { max: 2 });
  await migrate(db);
  try {
    const result = await seedDatabase(db, { force });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await db.close();
  }
}
