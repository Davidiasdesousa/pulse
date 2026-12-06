import { MARCA, moldura } from "../layout.mjs";

/** @param {{nome?: string, clinica: string, quemConvidou?: string, link: string, origem?: string}} d */
export default function render(d) {
  return {
    subject: `Convite para a equipe da ${d.clinica} no ${MARCA}`,
    ...moldura({
      titulo: `Você foi convidado para a ${d.clinica}.`,
      paragrafos: [
        `Olá${d.nome ? `, ${d.nome}` : ""}! ${d.quemConvidou ? `${d.quemConvidou} convidou você` : "Você foi convidado"} para a equipe da ${d.clinica} no ${MARCA}.`,
        "Abra o convite para criar sua senha e entrar no painel da clínica.",
      ],
      botao: { texto: "Aceitar convite", link: d.link },
      rodape: "Se você não esperava este convite, ignore este e-mail.",
      origem: d.origem,
    }),
  };
}
