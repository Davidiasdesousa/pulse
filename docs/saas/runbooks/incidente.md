# Runbook: incidente

Vale para qualquer coisa que pare ou ameace o serviço das clínicas, ou que exponha dados. No piloto a operação é uma pessoa só: **o Davi responde por tudo** (detectar, decidir, corrigir e comunicar). Quando houver mais gente, a tabela da seção 2 diz quem assume cada papel.

## 1. Severidade

| Nível | O que é | Exemplos | Resposta |
|---|---|---|---|
| **SEV1** | Todas as clínicas sem o serviço, perda de dados ou **dado pessoal exposto** | `/api/ready` 503 para todos; banco corrompido; vazamento entre clínicas; chave mestra ou dump vazado | na hora, a qualquer hora; comunicação em até 1 h |
| **SEV2** | Uma função importante fora para muitas clínicas, ou uma clínica inteira fora | WhatsApp gerenciado parado (Evolution); cobrança sem webhook; e-mail parado; site de uma clínica fora | no mesmo dia, em horário comercial estendido |
| **SEV3** | Problema localizado, com contorno | uma instância de WhatsApp travada; um webhook de clínica falhando; lentidão numa tela | no próximo dia útil |

Na dúvida, suba um nível. Todo incidente com dado pessoal é SEV1 até prova em contrário.

## 2. Papéis

| Papel | O que faz | No piloto |
|---|---|---|
| Responsável pelo incidente | decide, coordena, declara o fim | Davi |
| Operação | diagnostica e corrige (runbooks abaixo) | Davi |
| Comunicação | avisa as clínicas e responde no canal de suporte | Davi |
| Encarregado de dados (LGPD) | avalia se houve incidente de dados e cuida da comunicação às clínicas controladoras | Davi, até haver o encarregado nomeado nos termos ([campos] dos textos legais da M10-T7) |

## 3. Primeiros 15 minutos

1. **Confirme o problema.** `curl -s -o /dev/null -w "%{http_code}\n" https://app.<raiz>/api/ready` e o monitor externo (M9b-T3) [a confirmar na M9]. Abra `/superadmin/sistema` (filas, e-mails, WhatsApp).
2. **Abra o registro do incidente** (seção 6) com a hora de início e o que se sabe.
3. **Classifique** (seção 1).
4. **Ache o runbook:**

   | Sintoma | Runbook |
   |---|---|
   | `/api/ready` 503, Postgres fora, disco | [disco cheio](disco-cheio.md), [restauração](restauracao.md) |
   | Erro logo depois de um deploy | [rollback](rollback.md) |
   | Fila crescendo, jobs com falha | [fila acumulada](fila-acumulada.md) |
   | WhatsApp de várias clínicas | [Evolution travado](evolution-travado.md), [WhatsApp](whatsapp.md) |
   | Cobrança, conta presa em somente leitura | [cobrança](cobranca.md) |
   | Segredo vazado | [rotação de chaves](rotacao-de-chaves.md) |
   | Dado de uma clínica aparecendo para outra | seção 5 |

5. **Logs:** saída padrão da api e do worker (no Coolify, aba de logs de cada aplicação [a confirmar na M9]; no dev, o terminal ou `docker compose -f docker-compose.dev.yml --profile stack logs -f api1 worker`).

## 4. Conter antes de consertar

Alavancas que reduzem o estrago enquanto a causa é investigada:

| Alavanca | Como | Efeito |
|---|---|---|
| Voltar a versão | [rollback](rollback.md) | desfaz um deploy ruim |
| Parar o worker | Stop da aplicação worker [a confirmar na M9] | nada de envio de WhatsApp, e-mail, webhook, cobrança ou purge; a api continua e a fila guarda tudo |
| Segurar o purge | `PULSO_PURGE_REAL=0` no worker | contas canceladas não são apagadas |
| Conta em somente leitura | Superadmin > Cobrança > "Forçar status" (só `owner`, com motivo) | a clínica lê e exporta, mas não grava |
| Derrubar sessões | `DELETE FROM sessions WHERE user_id = ...` ou de todos ([rotação, seção 7](rotacao-de-chaves.md#7-acessos-de-pessoas)) | expulsa quem está logado |
| Trocar um segredo | [rotação de chaves](rotacao-de-chaves.md) | corta o acesso de quem tem o segredo antigo |
| Ver como a clínica vê | Superadmin > Conta > "Acessar como suporte" (motivo obrigatório, 30 min, sem prontuário, aparece para o dono) | reproduzir sem pedir senha |

Antes de qualquer operação que apague ou sobrescreva dados, tire um dump ([restauração, seção 2](restauracao.md#2-backup-manual-antes-de-uma-operação-arriscada)).

## 5. Incidente de dados pessoais

Exemplos: dado de uma clínica visível para outra, dump ou backup exposto, chave mestra vazada, conta de superadmin invadida, exportação entregue à pessoa errada.

1. **Contenha** (seção 4): derrube sessões, troque segredos, tire do ar a rota afetada (rollback ou correção).
2. **Preserve evidências:** não apague logs. Exporte a auditoria do período: Superadmin > Auditoria (ações da plataforma, `platform_audit`) e, por clínica, o registro de auditoria da clínica (`audit_log`).
3. **Delimite:** quais clínicas, quais titulares (pacientes, equipe), quais dados (cadastro, prontuário, conversas), de quando a quando. A suíte de isolamento (`test/isolation.test.mjs` e, depois do merge da `saas/m10x`, `test/isolation-fronteiras.test.mjs`) ajuda a reproduzir: escreva o caso que vazou como teste antes de corrigir.
4. **Comunique as clínicas afetadas** (controladoras) no prazo do contrato com elas (DPA da M10-T7: até [48] horas depois de tomar conhecimento, prazo ainda entre colchetes até a revisão do advogado). A comunicação traz: natureza do incidente, dados e titulares afetados, medidas tomadas e contato para acompanhamento.
5. A comunicação à ANPD e aos titulares é decisão da clínica (controladora); a plataforma entrega o que tiver para isso. Peça orientação ao advogado (DUVIDAS Q16) no mesmo dia.

## 6. Comunicação

- **Canal:** o canal de suporte do go-live ([go/no-go](../go-no-go.md), item "canal de suporte") [a definir pelo Davi]. Sem página de status por enquanto.
- **Quando:** SEV1 em até 1 h do início e a cada 2 h até o fim; SEV2 no mesmo dia; SEV3 só a quem foi afetado.
- **Modelo do aviso:**

  > **[Bio Leitura] Instabilidade em <função>** (<hora de início>)
  > O que está acontecendo: <o que a clínica percebe, em uma frase>.
  > O que fazer enquanto isso: <contorno, se houver; por exemplo, "as mensagens dos pacientes continuam chegando no celular da clínica">.
  > Próxima atualização: <hora>.

- **Fim:** avise que voltou, o que pode ter ficado para trás (mensagens não enviadas para reenviar, e-mails atrasados) e que o relato completo vem depois.

## 7. Pós-mortem

Para todo SEV1 e SEV2, em até 5 dias úteis, sem procurar culpado. Guarde em `docs/saas/incidentes/AAAA-MM-DD-<assunto>.md`:

```markdown
# Incidente AAAA-MM-DD: <assunto>

- Severidade: SEV<n>
- Início / detecção / contenção / fim: <horários>
- Impacto: <clínicas, funções, dados; RPO e RTO reais se houve restauração>
- Como foi detectado: <monitor, clínica, revisão>

## Linha do tempo
- HH:MM <fato>

## Causa
<o que aconteceu e por que as proteções não pegaram>

## O que funcionou e o que não funcionou

## Ações
| Ação | Dono | Prazo | Tarefa no BACKLOG |
|---|---|---|---|
```

As ações viram tarefas no BACKLOG (ou decisões no Registro de decisões). Se o incidente mostrou um runbook errado ou faltando, corrija o runbook no mesmo PR.
