/* "Minha conta" (M6-T10): assinatura, clínicas da conta, exportação total (M10-T3) e histórico de
   acesso do suporte. */
import React, { useEffect, useState } from "react";
import { Headset, ShieldCheck } from "lucide-react";
import { ApiError } from "../lib/api";
import { carregarMinhaConta, type MinhaConta as Dados } from "../lib/api-conta";
import { AssinaturaHeroi, PlanosConta, useAssinatura } from "../components/AssinaturaConta";
import { ExportacaoConta } from "../components/ExportacaoConta";
import "../styles/superadmin.css";

const STATUS: Record<Dados["account"]["status"], string> = {
  trial: "Em teste grátis",
  active: "Ativa",
  overdue: "Pagamento atrasado",
  read_only: "Somente leitura",
  suspended: "Suspensa",
  cancelled: "Cancelada",
};

function dia(iso: string | null): string {
  return iso ? new Date(iso).toLocaleDateString("pt-BR") : "—";
}

function quando(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";
}

function diasAte(iso: string | null): number | null {
  if (!iso) return null;
  return Math.ceil((new Date(iso).getTime() - Date.now()) / 86_400_000);
}

/** Minha conta: bloco da assinatura (5) ao lado das clínicas (7); embaixo, o histórico do suporte. */
export const MinhaConta: React.FC = () => {
  const [dados, setDados] = useState<Dados | null>(null);
  const [erro, setErro] = useState<{ texto: string; dono: boolean } | null>(null);
  const assinatura = useAssinatura();

  useEffect(() => {
    carregarMinhaConta()
      .then(setDados)
      .catch((e) =>
        setErro({
          texto: e instanceof Error ? e.message : "Não foi possível abrir a conta.",
          dono: !(e instanceof ApiError && e.code === "ACCOUNT_FORBIDDEN"),
        }),
      );
  }, []);

  const cabecalho = (
    <div className="page-head">
      <div className="page-head-copy">
        <span className="page-eyebrow">Sistema</span>
        <h1 className="page-title">Minha conta.</h1>
        <p className="page-sub">A assinatura, as clínicas da conta e quem da equipe Bio Leitura entrou nelas.</p>
      </div>
    </div>
  );

  if (erro)
    return (
      <div className="sa-pagina">
        {cabecalho}
        <div className="empty-state">
          <p className="empty-state-title">{erro.dono ? "Não deu para abrir a conta." : "Só o dono da conta vê esta tela."}</p>
          <p className="empty-state-desc">{erro.dono ? erro.texto : "Assinatura, clínicas e acessos do suporte ficam com quem criou a conta. Peça a ele o que precisar."}</p>
        </div>
      </div>
    );
  if (!dados)
    return (
      <div className="sa-pagina">
        {cabecalho}
        <div className="panel">
          <p className="panel-sub">Carregando…</p>
        </div>
      </div>
    );

  const restam = dados.account.status === "trial" ? diasAte(dados.account.trialEndsAt) : null;

  return (
    <div className="sa-pagina">
      {cabecalho}
      <div className="mc-topo">
        <section className="panel-action mc-assinatura" aria-labelledby="mc-assinatura">
          <span id="mc-assinatura" className="sa-heroi-rotulo">Assinatura</span>
          <strong className="sa-heroi-numero">{STATUS[dados.account.status] || dados.account.status}</strong>
          <span className="sa-heroi-sub">
            {restam !== null
              ? restam > 0
                ? `Seu teste termina em ${restam} dia${restam === 1 ? "" : "s"} (${dia(dados.account.trialEndsAt)}).`
                : "Seu teste terminou."
              : dados.account.planId
                ? `Plano ${dados.account.planId}.`
                : "Sem plano escolhido."}
          </span>
          {dados.account.purgeAt && (
            <span className="sa-heroi-sub" role="note">
              Consulta e exportação até {dia(dados.account.purgeAt)}. Depois disso os dados das clínicas são apagados: exporte antes.
            </span>
          )}
          <AssinaturaHeroi dados={assinatura.dados} criadaEm={dados.account.createdAt} />
        </section>

        <section className="panel" aria-labelledby="mc-dados">
          <h2 id="mc-dados" className="panel-title">{dados.account.name || "Conta"}</h2>
          <dl className="sa-dl">
            <div><dt>Dono</dt><dd>{dados.owner.name}</dd></div>
            <div><dt>Conta criada</dt><dd>{dia(dados.account.createdAt)}</dd></div>
            <div><dt>Clínicas</dt><dd className="sa-mono">{dados.clinics.length}</dd></div>
            <div className="mc-dl-largo">
              <dt>E-mail</dt>
              <dd>
                <span className="mc-email">{dados.owner.email}</span>
                {!dados.owner.emailVerified && <span className="badge badge-warn"> não confirmado</span>}
              </dd>
            </div>
          </dl>
          <ul className="sa-dl-lista mc-clinicas">
            {dados.clinics.map((c) => (
              <li key={c.id}>
                <span>
                  <strong>{c.name}</strong>
                  <small className="sa-mudo"> /{c.slug}{c.city ? ` · ${c.city}${c.state ? `/${c.state}` : ""}` : ""}</small>
                </span>
                <span className="sa-mudo">{c.members} na equipe</span>
              </li>
            ))}
          </ul>
        </section>
      </div>

      <PlanosConta dados={assinatura.dados} erro={assinatura.erro} recarregar={assinatura.recarregar} />

      <ExportacaoConta />

      <section className="panel" aria-labelledby="mc-suporte">
        <h2 id="mc-suporte" className="panel-title">
          <Headset size={16} strokeWidth={2} aria-hidden="true" /> Acessos do suporte
        </h2>
        <p className="panel-sub">
          <ShieldCheck size={14} strokeWidth={2} aria-hidden="true" /> Quando a equipe Bio Leitura entra para ajudar, ela usa acesso de recepção por no máximo 30 minutos e não vê prontuário, notas nem exames.
        </p>
        {dados.supportAccess.length === 0 ? (
          <p className="panel-sub">Ninguém da equipe entrou nas suas clínicas até agora.</p>
        ) : (
          <ul className="sa-linha-tempo">
            {dados.supportAccess.map((s) => (
              <li key={s.id}>
                <strong>{s.by}</strong> entrou em {s.clinicName}
                <span className="sa-mudo">
                  {" "}
                  · {quando(s.startedAt)} {s.active ? "· acessando agora" : `até ${quando(s.endedAt)}`}
                </span>
                <p>Motivo: {s.reason}</p>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
};
