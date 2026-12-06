# Runbook: Evolution travada

A Evolution API (v2.3.8) é da plataforma, com uma instância `pulso_<clinicId>` por clínica. O detalhe de cada caso (QR, reconexão, banimento, troca de número, checklist com celular) está no [runbook do WhatsApp](whatsapp.md). Este aqui é o atalho para quando **várias clínicas** param ao mesmo tempo.

## 1. Uma clínica ou todas?

Abra `/superadmin/sistema`, bloco **WhatsApp**: ele mostra o estado gravado de cada instância e, para as 25 primeiras, o estado ao vivo na Evolution (prazo de 3 s cada). Pelo banco:

```sql
SELECT managed_state, count(*), max(managed_state_at)
  FROM wa_connections WHERE provider = 'evolution_managed' GROUP BY 1;
```

| Quadro | Vá para |
|---|---|
| Só uma clínica com problema | [whatsapp.md, seção 3](whatsapp.md#3-instância-travada) |
| Muitas instâncias saindo de `open` ao mesmo tempo, ou o `/system` sem estado ao vivo | seção 2 deste runbook |
| Instâncias `open`, mas as mensagens não chegam no Pulso | seção 3 |
| Instâncias `open`, mas os envios não saem | seção 4 |

## 2. A Evolution inteira não responde

```bash
curl -s -o /dev/null -w "%{http_code}\n" "$PULSO_EVOLUTION_URL/"           # a raiz responde?
curl -s -H "apikey: $PULSO_EVOLUTION_API_KEY" "$PULSO_EVOLUTION_URL/instance/connectionState/pulso_<clinicId>"
```

No dev, o container é `pulso-evolution-dev`. Em produção, o serviço Evolution do Coolify, na rede interna, sem porta pública [a confirmar na M9: nome do serviço e do container].

1. Logs: `docker logs --tail 200 pulso-evolution-dev` (produção: logs do serviço no Coolify [a confirmar na M9]). Erro de banco: confira o Postgres da Evolution (`pulso-evolution-pg-dev` no dev). Falta de memória: veja `docker stats` (a Evolution tem 2 GB no orçamento da M9a-T3 [a confirmar na M9]).
2. Reinicie: `docker restart pulso-evolution-dev` (produção: Restart do serviço no Coolify). As sessões ficam no volume `/evolution/instances` e no banco dela, e as instâncias voltam sozinhas em 1 ou 2 minutos.
3. Confira com o smoke: `node scripts/evolution-smoke.mjs` (cria, confere e apaga uma instância de teste; tudo `ok`).
4. Se o volume ou o banco da Evolution se perderam, as clínicas leem o QR de novo. Restaure o banco `evolution` pelo [runbook de restauração](restauracao.md) antes de pedir isso a elas.

Enquanto a Evolution está fora:

- o `wa.send` falha na hora com a instância fechada e a mensagem aparece como "não enviada" para o atendente reenviar;
- as mensagens dos pacientes ficam no celular da clínica e não entram no Pulso. A Evolution não reenvia eventos antigos quando volta.

## 3. Mensagens não chegam no Pulso

O webhook é `POST /api/public/whatsapp/<clinicId>/webhook?token=...` com a origem de `PULSO_EVOLUTION_WEBHOOK_BASE` (ou `PULSO_PUBLIC_URL`).

1. A Evolution está chamando? `docker logs pulso-evolution-dev 2>&1 | grep -i webhook | tail`.
2. O Pulso está recusando? Token errado dá 401; evento de outra instância dá 200 com `queued: 0` (logs da api).
3. O evento entrou na fila e parou? `SELECT state, count(*) FROM pgboss.job WHERE name = 'wa.inbound' GROUP BY 1;` Acumulado: [fila acumulada](fila-acumulada.md). Na fila de falhas (`wa.inbound.dead`): reprocesse pela seção 5 de lá.
4. A origem do webhook mudou (domínio novo, troca de `PULSO_PUBLIC_URL` ou de `PULSO_EVOLUTION_WEBHOOK_BASE`)? As instâncias antigas continuam chamando a URL velha. Com a origem nova já no ambiente, regrave o webhook de todas de uma vez (a sessão do WhatsApp não cai, ninguém precisa ler QR de novo):

   ```bash
   node scripts/evolution-webhooks.mjs --regravar                       # ensaio: lista as instâncias e a URL nova, não muda nada
   node scripts/evolution-webhooks.mjs --regravar --aplicar             # regrava todas
   node scripts/evolution-webhooks.mjs --regravar --aplicar --clinica <clinicId>   # só uma
   ```

   Precisa de `DATABASE_URL`, `PULSO_EVOLUTION_URL`, `PULSO_EVOLUTION_API_KEY` e da origem nova (`PULSO_EVOLUTION_WEBHOOK_BASE`, senão `PULSO_PUBLIC_URL`); rode no container da api ou do worker, que já têm tudo [a confirmar na M9: o nome do serviço no Coolify]. Cada instância ganha um token novo, com a mesma janela do Conectar: o token anterior vale sem prazo até a Evolution aceitar o novo e depois mais 5 min, então eventos já a caminho não se perdem. Saída por instância: `ok`, `pulada` (Conectar em andamento: rode de novo em 2 min) ou `falhou` (a Evolution recusou: o token de antes continua valendo; rode de novo). Sai com código 1 se alguma falhar. Desconectar e Conectar pela tela continua funcionando para uma clínica só.

## 4. Envios não saem

```sql
SELECT state, count(*) FROM pgboss.job WHERE name = 'wa.send' GROUP BY 1;
SELECT status, count(*) FROM wa_messages WHERE created_at::timestamptz > now() - interval '1 hour' GROUP BY 1;
```

- `wa.send` em `retry`/`failed` com a instância `open`: veja o erro (`output`) na [fila acumulada](fila-acumulada.md#2-diagnóstico). Muitas falhas seguidas num número só podem ser banimento ([whatsapp.md, seção 5](whatsapp.md#5-banimento)).
- O intervalo entre envios da mesma instância é `PULSO_WA_SEND_INTERVAL_MS` (padrão 1000 ms). Uma clínica com disparo grande enfileira e espera: é normal.
- Mensagem `queued` sem job vivo vira "não enviada" na limpeza de hora em hora.

## 4b. Instância de conta apagada ainda na Evolution

O purge da conta (offboarding) tira a instância `pulso_<clinicId>` de cada clínica apagada. A que não sai na hora (Evolution fora, rede, worker sem `PULSO_EVOLUTION_URL`) vira o job `wa.instance.del` (payload `{ instance }`, 9 tentativas em ~6 h). Para ver as que esgotaram:

```sql
SELECT data->>'instance' AS instancia, output, completed_on FROM pgboss.job
 WHERE name = 'wa.instance.del' AND state = 'failed' ORDER BY completed_on DESC;
```

Com a Evolution de volta, reenfileire pela [fila acumulada](fila-acumulada.md#5-reprocessar-e-cancelar) (fila `wa.instance.del`), ou apague à mão: `curl -X DELETE -H "apikey: $PULSO_EVOLUTION_API_KEY" "$PULSO_EVOLUTION_URL/instance/delete/<instancia>"`.

## 5. Depois

- Anote o incidente ([runbook de incidente](incidente.md)): começo, fim, clínicas afetadas e a causa.
- Se a causa foi memória ou versão, registre a decisão (limite do container, versão fixada) no BACKLOG.
