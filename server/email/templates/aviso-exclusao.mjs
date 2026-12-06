import { MARCA, moldura, textoSemLink } from "../layout.mjs";

/** M10-T4: aviso final (D-7) antes de apagar os dados da conta cancelada (DUVIDAS Q7 e Q16). */
/** @param {{nome?: string, dataExclusao?: string, link: string, origem?: string}} dados */
export default function render(dados) {
  const d = { ...dados, nome: textoSemLink(dados.nome) };
  return {
    subject: `Aviso final: os dados da sua conta do ${MARCA} serão apagados${d.dataExclusao ? ` em ${d.dataExclusao}` : ""}`,
    ...moldura({
      titulo: "Os dados da sua conta serão apagados em 7 dias.",
      paragrafos: [
        `Olá${d.nome ? `, ${d.nome}` : ""}! A assinatura foi cancelada e o prazo de consulta e exportação está acabando${d.dataExclusao ? `: em ${d.dataExclusao}` : ""} apagaremos as clínicas da conta, com pacientes, prontuários, agenda, financeiro, conversas e arquivos.`,
        "Geramos agora uma exportação completa e você vai receber o link para baixar em outro e-mail. A guarda do prontuário (20 anos, Lei 13.787/2018) é da clínica: baixe e guarde o pacote.",
        "Se quiser continuar usando, fale com o suporte antes dessa data para reativar a conta.",
      ],
      botao: { texto: "Abrir Minha conta", link: d.link },
      origem: d.origem,
    }),
  };
}
