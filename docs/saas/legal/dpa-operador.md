# Acordo de Tratamento de Dados (Bio Leitura como operador)

> **Modelo: precisa de revisão por advogado antes de publicar.** Os trechos entre colchetes, como [razão social], são campos a preencher. Este texto não é orientação jurídica (DUVIDAS Q16).

Última atualização: [data da publicação]

Este Acordo faz parte dos [Termos de Uso](./termos-de-uso.md) do Bio Leitura e vale enquanto a clínica usar a plataforma, além do prazo de saída previsto na cláusula 11.

## 1. Partes e papéis

- **Controladora:** a clínica titular da conta no Bio Leitura, identificada no cadastro ([razão social ou nome da clínica], [CNPJ ou CPF]). Ela decide por que e como os dados dos pacientes são tratados.
- **Operadora:** [razão social], CNPJ [CNPJ], que mantém a plataforma Bio Leitura e trata os dados **em nome da Controladora** (LGPD, art. 5º, VII, e art. 39).

## 2. Objeto

A Operadora trata os Dados da Clínica só para prestar o serviço contratado: guardar, organizar, exibir, transmitir (WhatsApp, e-mail, Pix e webhooks configurados pela clínica), fazer cópia de segurança e apagar. A descrição do tratamento está no **Anexo I**.

## 3. Instruções da Controladora

- A Operadora trata os dados **somente conforme as instruções documentadas** da Controladora. Essas instruções são estes Termos, este Acordo e as configurações que a clínica faz no painel, como integrações, inteligência artificial, mensagens automáticas e permissões da equipe.
- A Operadora não usa os Dados da Clínica para finalidade própria, não os vende e não os usa para treinar modelos de inteligência artificial.
- Se uma instrução parecer contrária à LGPD, a Operadora avisa a Controladora antes de cumpri-la.

## 4. Confidencialidade e acesso da equipe da Operadora

- Quem trabalha para a Operadora assina compromisso de sigilo e só acessa dados quando precisa para operar ou dar suporte.
- **Suporte sem prontuário (DUVIDAS Q17):** o acesso de suporte à conta da clínica exige motivo registrado, dura no máximo 30 minutos e tem as permissões da recepção. Prontuário, notas clínicas, exames e anexos ficam ocultos, e o acesso aparece para o dono da clínica.
- A equipe da plataforma usa autenticação em dois fatores, e toda ação administrativa fica registrada numa trilha de auditoria.

## 5. Medidas de segurança (LGPD, art. 46)

- Tráfego cifrado (HTTPS/TLS) em todas as páginas e na API.
- Senhas guardadas com hash forte (scrypt). As credenciais de integração, como chaves de IA, Meta e WhatsApp, ficam cifradas no banco.
- Isolamento lógico entre clínicas, com testes automáticos de acesso cruzado em toda versão. Os arquivos ficam num armazenamento privado, e o download passa por checagem de acesso.
- Permissões por função na equipe da clínica, sessão com expiração e proteção contra falsificação de requisição.
- Cópias de segurança a cada hora, guardadas por [prazo] em [local].
- Registro de acesso e de ações (quem, o quê e quando), guardado por [prazo].
- [Outras medidas: teste de invasão, plano de resposta a incidentes, política de senhas da equipe.]

## 6. Suboperadores

- A Controladora autoriza os suboperadores do **Anexo II**. A Operadora exige de cada um obrigações de proteção de dados equivalentes às deste Acordo e responde por eles perante a Controladora.
- Para incluir ou trocar um suboperador, a Operadora avisa com [30] dias de antecedência, por e-mail ao dono da conta e no painel. A Controladora pode se opor por motivo razoável. Se não houver acordo, ela pode cancelar sem multa.
- **Provedores escolhidos pela clínica:** o provedor de inteligência artificial e a API oficial do WhatsApp são ligados pela clínica, com chave ou conta dela. Nesses casos, a Operadora só transmite os dados conforme a configuração da clínica, que também tem relação direta com esse provedor.

## 7. Transferência internacional (LGPD, art. 33)

Alguns suboperadores podem tratar dados fora do Brasil, como a Meta (WhatsApp) e provedores de inteligência artificial. A transferência ocorre com as garantias do art. 33 da LGPD [cláusulas-padrão da ANPD ou outra base] e só para os serviços que a clínica liga. A lista de países está no Anexo II.

## 8. Direitos dos titulares

A Operadora ajuda a Controladora a atender os pedidos dos pacientes (LGPD, art. 18). A plataforma tem ferramentas para exportar os dados de um paciente, corrigir, arquivar a ficha (preservando o prontuário) e apagar quem nunca foi atendido. Pedido que chegar direto à Operadora é repassado à Controladora em até [5] dias úteis, sem resposta ao titular sobre o mérito.

## 9. Incidentes de segurança (LGPD, art. 48)

A Operadora comunica à Controladora, em até **[48] horas** depois de tomar conhecimento, qualquer incidente que possa causar risco ou dano relevante aos titulares. A comunicação traz o que se sabe: natureza do incidente, dados e titulares afetados, medidas tomadas e contato para acompanhamento. Cabe à Controladora decidir sobre a comunicação à ANPD e aos titulares, e a Operadora fornece o que estiver ao seu alcance para isso.

## 10. Auditoria e prestação de contas

A Operadora mantém registro das operações de tratamento (art. 37). A pedido da Controladora, até [1] vez por ano, responde a questionário de segurança e apresenta [relatórios ou certificações disponíveis]. Auditoria presencial depende de acordo prévio sobre escopo, sigilo e custos.

## 11. Término, exportação e exclusão

- Depois do cancelamento, a conta fica **em leitura por [90] dias**. Nesse prazo, a Controladora pode baixar a **exportação total**: um arquivo por tabela, mais os arquivos guardados (exames, anexos, fotos e mídias), por link com validade de 72 horas.
- **Prontuário:** a guarda por no mínimo **20 anos** (Lei 13.787/2018 e normas do conselho profissional) é obrigação da **Controladora**. Antes da exclusão, a Operadora entrega a exportação e avisa a Controladora. Depois do prazo, a Operadora **apaga** os Dados da Clínica e **não guarda o prontuário** (DUVIDAS Q16), salvo contratação de guarda estendida [se oferecida].
- A exclusão fica registrada. As cópias de segurança que ainda tiverem os dados expiram em até [prazo dos backups].
- A Operadora pode guardar o mínimo exigido por lei a ela própria, como dados de cobrança da conta e registros de acesso (Marco Civil da Internet, art. 15), pelo prazo legal.

## 12. Responsabilidade

Cada parte responde pelos danos que causar ao violar a LGPD ou este Acordo, nos termos dos arts. 42 a 45 da LGPD. A Operadora responde solidariamente quando descumprir a lei ou deixar de seguir as instruções lícitas da Controladora. Os limites de responsabilidade dos Termos de Uso valem aqui, salvo o que a lei não permitir limitar.

## 13. Vigência

Este Acordo vale enquanto durar a conta e até a exclusão prevista na cláusula 11. As cláusulas de sigilo e de responsabilidade continuam valendo depois disso.

---

## Anexo I: descrição do tratamento

| Item | Descrição |
|---|---|
| Titulares | Pacientes e interessados (leads) da clínica; equipe da clínica; pessoas que conversam com a clínica pelo WhatsApp |
| Dados | Cadastro (nome, telefone, e-mail, CPF, data de nascimento); **dados de saúde** (queixa, triagem, alergias, medicamentos, prontuário, exames, anexos); agenda e presença; conversas e mídias do WhatsApp; valores, cobranças e Pix; registros de acesso |
| Finalidade | Prestar o serviço de gestão da clínica contratado pela Controladora |
| Operações | Coleta pelos formulários e integrações, armazenamento, consulta, organização, transmissão conforme as configurações da clínica, cópia de segurança, exportação e exclusão |
| Duração | Enquanto a conta existir e até a exclusão prevista na cláusula 11 |
| Local | Servidores em [país/região do provedor de hospedagem] |

## Anexo II: suboperadores

| Suboperador | Finalidade | Dados | Local |
|---|---|---|---|
| [Provedor de hospedagem (servidor e banco de dados)] | Hospedar a plataforma e o banco | Todos os Dados da Clínica | [país] |
| [Provedor de armazenamento de arquivos (S3)] | Guardar exames, anexos, fotos, mídias e cópias de segurança | Arquivos da clínica e backups | [país] |
| Asaas ([razão social do Asaas]) | Cobrança da assinatura da conta | Dados do dono da conta (nome, e-mail, CPF/CNPJ) e da cobrança; **nenhum dado de paciente** | Brasil |
| [Provedor de e-mail transacional (SMTP)] | Enviar e-mails de conta, avisos de cobrança e links | E-mail e nome do destinatário, conteúdo do aviso | [país] |
| Evolution API (operada pelo Bio Leitura em [provedor de hospedagem]) | WhatsApp gerenciado da clínica | Número, nome e mensagens dos contatos | [país] |
| Meta Platforms (WhatsApp Cloud API), se a clínica ligar | WhatsApp oficial da clínica | Número, nome e mensagens dos contatos | Estados Unidos e outros |
| Provedor de inteligência artificial escolhido pela clínica (por exemplo [OpenAI, Anthropic, Google ou modelo local]), se ligado | Resposta automática e apoio no WhatsApp e no painel | Trechos de conversa e o contexto enviado ao modelo | [país do provedor] |
