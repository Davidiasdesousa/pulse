import React, { useEffect, useState } from "react";
import { ArrowRight, Check } from "lucide-react";
import { carregarSitePlataforma, type PlanoVitrine, type SitePlataformaPayload } from "../lib/api-site";
import { FEATURE_LABEL, LIMITE_LABEL, type Feature } from "../lib/api-platform";
import "../styles/site-plataforma.css";

/* Site da plataforma na raiz do dominio (M8-T6). Textos de venda, termos e privacidade sao
   placeholder ate a DUVIDAS Q2/Q16. */

function preco(p: PlanoVitrine): string {
  if (p.priceCents <= 0) return "Sob consulta";
  const v = (p.priceCents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
  return `${v}/${p.billingInterval === "year" ? "ano" : "mês"}`;
}

const DESTAQUES = [
  { titulo: "Site com agendamento", texto: "Uma página da clínica no seu endereço, com horários livres e confirmação automática." },
  { titulo: "WhatsApp e lembretes", texto: "Confirmação, lembrete e triagem pelo WhatsApp, sem planilha nem recado perdido." },
  { titulo: "Prontuário e financeiro", texto: "Atendimento, prontuário, recebimentos e relatórios no mesmo painel." },
];

export const SitePlataforma: React.FC = () => {
  const [site, setSite] = useState<SitePlataformaPayload | null>(null);
  const [erro, setErro] = useState(false);

  useEffect(() => {
    carregarSitePlataforma()
      .then(setSite)
      .catch(() => setErro(true));
  }, []);

  const nome = site?.brand.name || "Bio Leitura";
  const cadastro = site?.signupUrl || "/cadastro";
  const entrar = site?.loginUrl || "/admin";

  return (
    <div className="sp-pagina">
      <header className="sp-topo">
        <a className="sp-marca" href="/">
          <img src={site?.brand.logoUrl || "/brand/logo.png"} alt="" width={32} height={32} />
          <span>{nome}</span>
        </a>
        <nav className="sp-nav">
          <a href="#planos">Planos</a>
          <a href={entrar}>Entrar</a>
          <a className="sp-botao" href={cadastro}>
            Criar conta
          </a>
        </nav>
      </header>

      <main>
        <section className="sp-heroi">
          <h1>Site, agenda e WhatsApp para a sua clínica</h1>
          <p>Seus pacientes agendam pelo site, recebem a confirmação pelo WhatsApp e você acompanha tudo num painel só.</p>
          <a className="sp-botao sp-botao-grande" href={cadastro}>
            Testar grátis <ArrowRight size={18} aria-hidden />
          </a>
        </section>

        <section className="sp-destaques" aria-label="O que vem no Bio Leitura">
          {DESTAQUES.map((d) => (
            <article key={d.titulo} className="sp-card">
              <h2>{d.titulo}</h2>
              <p>{d.texto}</p>
            </article>
          ))}
        </section>

        <section id="planos" className="sp-planos">
          <h2>Planos</h2>
          {erro && <p className="sp-aviso">Não foi possível carregar os planos agora. Tente de novo em instantes.</p>}
          {!erro && !site && <p className="sp-aviso">Carregando planos…</p>}
          {site && site.plans.length === 0 && <p className="sp-aviso">Os planos estão sendo atualizados. Crie sua conta e teste grátis.</p>}
          <div className="sp-grade">
            {site?.plans.map((p) => (
              <article key={p.id} className="sp-card sp-plano">
                <h3>{p.name}</h3>
                {p.description && <p className="sp-plano-desc">{p.description}</p>}
                <p className="sp-preco">{preco(p)}</p>
                <ul>
                  {p.features.map((f) => (
                    <li key={f}>
                      <Check size={16} aria-hidden /> {FEATURE_LABEL[f as Feature] || f}
                    </li>
                  ))}
                  {Object.entries(p.limits).map(([k, v]) => (
                    <li key={k} className="sp-limite">
                      {LIMITE_LABEL[k as keyof typeof LIMITE_LABEL] || k}: {v}
                    </li>
                  ))}
                </ul>
                <a className="sp-botao" href={cadastro}>
                  Começar
                </a>
              </article>
            ))}
          </div>
        </section>

        <section id="termos" className="sp-legal">
          <h2>Termos de uso</h2>
          <p>[Texto dos termos de uso da plataforma: placeholder até a revisão jurídica.]</p>
        </section>
        <section id="privacidade" className="sp-legal">
          <h2>Privacidade</h2>
          <p>[Política de privacidade da plataforma: placeholder até a revisão jurídica.]</p>
        </section>
      </main>

      <footer className="sp-rodape">
        <span>
          © {new Date().getFullYear()} {nome}
        </span>
        <a href="#termos">Termos</a>
        <a href="#privacidade">Privacidade</a>
      </footer>
    </div>
  );
};
