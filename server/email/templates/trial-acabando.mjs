import { MARCA, moldura, textoSemLink } from "../layout.mjs";

/** @param {{nome?: string, dias: number, dataFim?: string, link: string, origem?: string}} dados */
export default function render(dados) {
  // Nome, clinica e quem convidou sao texto livre de usuario: sem link clicavel.
  const d = { ...dados, nome: textoSemLink(dados.nome), clinica: textoSemLink(dados.clinica), quemConvidou: textoSemLink(dados.quemConvidou) };
  const dias = Math.max(0, Number(d.dias) || 0);
  const quando = dias === 0 ? "hoje" : dias === 1 ? "amanhã" : `em ${dias} dias`;
  return {
    subject: `Seu teste do ${MARCA} termina ${quando}`,
    ...moldura({
      titulo: `Seu teste grátis termina ${quando}.`,
      paragrafos: [
        `Olá${d.nome ? `, ${d.nome}` : ""}! O período de teste da sua conta termina ${quando}${d.dataFim ? ` (${d.dataFim})` : ""}.`,
        "Escolha um plano para continuar agendando, cobrando e atendendo sem interrupção. Seus dados continuam guardados.",
      ],
      botao: { texto: "Escolher um plano", link: d.link },
      origem: d.origem,
    }),
  };
}
