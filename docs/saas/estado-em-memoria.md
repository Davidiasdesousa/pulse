# Mapa do estado em memória (M1-T8)

Estado que `server/*.mjs` guarda entre requisições. Base para M3 (API sem estado) e M5 (Evolution no lugar do Baileys). Linhas conferidas em 05/12/2026 na branch `saas/m1` (a tabela guarda as linhas daquela época); a conferência da M3-T9 está no fim, com as linhas de 06/12/2026.

Legenda da coluna "Com 2+ instâncias": o que quebra se duas réplicas da API rodarem atrás de um balanceador.

| # | Onde | O que guarda | Quem lê/escreve | Com 2+ instâncias | Saída |
|---|------|--------------|-----------------|-------------------|-------|
| 1 | `ai.mjs:252` `turns` (Map) | contactId -> ticket da última mensagem que agendou resposta da IA | `ai.mjs:904-908` (debounce), `:925` (invalida) | A mensagem 1 cai na instância A, a 2 na B: cada uma tem ticket 1 e as duas respondem (resposta duplicada). | ~~M3-T3 (`wa_contacts.ai_ticket`)~~ **Resolvido (M3-T3):** o Map saiu; `UPDATE ... SET ai_ticket = ai_ticket + 1 RETURNING` por mensagem e por resposta humana |
| 2 | `ai.mjs:253` `lastAway` (Map) | contactId -> hora do último aviso "fora do horário" | `ai.mjs:832-834` | O aviso sai de novo por instância; o cliente recebe o aviso repetido. | ~~M3-T3 (`wa_contacts.last_away_at`)~~ **Resolvido (M3-T3):** o Map saiu; `UPDATE` condicional atômico (um aviso por hora mesmo com duas instâncias) |
| 3 | `ai.mjs:915` `setTimeout(run, waitMs)` | timer do debounce; guarda o ticket por closure | agendado em `:915`, compara com `turns` | O timer morre se a instância reinicia ou escala para zero: a mensagem fica sem resposta. | ~~M3-T3 (job pg-boss com `startAfter`)~~ **Resolvido (M3-T3):** job `ai.reply` com `startAfter = debounceSec`, descartado no worker se o ticket mudou |
| 4 | `auth.mjs:42` `buckets` em `createRateLimiter` | contagem de falhas por chave dentro da janela | `check/hit` em `auth.mjs:822-841`; instâncias: `accountLimiter`/`ipLimiter` (`:638-639`), `apiKeyFailures` (`:521`), padrão em `index.mjs:44` | O limite vira N x o configurado (um atacante alterna instâncias); o bloqueio de uma não vale na outra. | ~~M3-T5 (`rate_limits` no Postgres)~~ **Resolvido (M3-T5):** com `db` (o app sempre passa) a contagem é a tabela `rate_limits` (`INSERT ... ON CONFLICT DO UPDATE` atômico, escopo por limitador, `apiKeyFailures` um por banco). O Map (`auth.mjs:64`) ficou só no `createRateLimiter()` sem `db` (scripts e testes de unidade). **Integração das trilhas:** os limitadores da trilha B (cadastro, forgot, verificação/redefinição por IP, reenvio da verificação e o código TOTP da plataforma) também usam a tabela, com escopo próprio (`cadastro-ip`, `forgot-*`, `token-ip`, `verificacao-reenvio`, `plataforma-mfa-*`) |
| 5 | `atendimento.mjs:88` `viewers` (Map de Map) | contactId -> userId -> { name, at }: quem está com a conversa aberta | `atendimento.mjs:549-555` | A presença só aparece para quem caiu na mesma instância. | ~~M3-T6 (`conversation_viewers`, TTL 60 s)~~ **Resolvido (M3-T6):** o Map saiu; tabela `conversation_viewers` (aparece quem abriu nos últimos 15 s, linha vence em 60 s e sai no toque da conversa e no `housekeeping`) |
| 6 | `whatsapp.mjs:137` `sessions` (Map) | clinicId -> sessão Baileys (`sock`, status, QR, `tries`, `manualStop`) | `whatsapp.mjs:301,457,615-619,757-793`; `resumeSavedSessions` no boot (`:776`) | Cada instância abre o mesmo número no WhatsApp (conflito de sessão, `connectionReplaced`); o QR/status só existe onde foi gerado. | M5-T5 (Baileys desligado no SaaS); sai com M5-T2/T3 |
| 7 | `whatsapp.mjs:618` `s.upsertTail` (cadeia de Promise por sessão) | serializa `messages.upsert` para manter a ordem de chegada | `whatsapp.mjs:745` | Só vale dentro da sessão; no SaaS não há sessão local. | M5-T3 (entrada normalizada) + M3-T4 (`wa.inbound` na fila). **M3-T4 feita:** o webhook HTTP (Meta e gateways) normaliza e enfileira `wa.inbound`; o Baileys ainda grava inline no processo da sessão até a M5 |
| 8 | `whatsapp.mjs:618` `s.sentIds` (Set, máx. 1000) | ids das mensagens enviadas pela API, para não tratá-las como "enviadas pelo celular" | `whatsapp.mjs:564-565,694` | A mensagem enviada pela instância A e o eco recebido pela B duplicam o registro. | M5-T4/T3 (envio pela fila `wa.send`; ids vêm da Evolution) |
| 9 | `whatsapp.mjs:618` `s.queues` (Map jid -> fila, máx. 500) + `createSendQueue` (`:97`) | espaçamento de envio por conversa (`SEND_GAP_MS` + jitter) | `whatsapp.mjs:569-573` | O espaçamento anti-banimento não é respeitado entre instâncias. | M5-T4 (1 msg/s por instância, `singletonKey` + `startAfter`) |
| 10 | `whatsapp.mjs:679` `setTimeout(connect, wait)` | reconexão com backoff, guiada por `s.tries` | `whatsapp.mjs:677-679` | Todas as instâncias tentam reconectar a mesma sessão. | M5-T5 (some com o Baileys; a Evolution reconecta sozinha) |
| 11 | `datasus.mjs:774` `syncInFlight` (let) | promessa da sincronização DATASUS em andamento | `datasus.mjs:1176-1295` | Duas instâncias sincronizam ao mesmo tempo e escrevem no mesmo `sus.sqlite`; o 409/"já em andamento" não vale entre elas. | ~~M3-T7 (`sus.sync` com `singletonKey`)~~ **Resolvido (M3-T7):** a sincronização é o job `sus.sync` numa fila `exclusive` (um na fila ou rodando, entre todas as instâncias) e só roda no worker; o `let` (`datasus.mjs:797`) agora só deduplica dentro do processo do worker |
| 12 | `datasus.mjs:176` `susDbCache` (Map caminho -> conexão SQLite) | handles abertos de `sus.sqlite` | `datasus.mjs:188-210` | Cada instância mantém o seu handle; é só conexão. O problema é o arquivo local, não o cache. | **M3-T7 feita:** a API abre `sus.sqlite` com `readOnly` (conexão própria no cache); quem escreve é o worker. O Map em si: aceitável por instância. **Atenção:** o arquivo precisa estar num volume compartilhado entre worker e APIs (no `docker-compose.dev.yml` do profile `stack`, `pulso-stack-data:/app/data`) |
| 13 | `datasus.mjs:449` `setTimeout` após `QUIT` do FTP | fecha o socket de controle | só `datasus.mjs:442-452` | Nenhum, timer da própria chamada. | Aceitável por instância |
| 14 | `security.mjs:54` `setupToken` (let) | código de instalação gerado no primeiro uso e impresso no log | `security.mjs:57-63` | Cada instância gera o seu código; quem lê o log da B digita na A e falha. | Sem tarefa. No SaaS o primeiro acesso é o superadmin (M2/M6); fixar `PULSO_SETUP_TOKEN` por env resolve na transição |
| 15 | `security.mjs:226` `origemTabelaPronta` (let) | flag "tabela criada" | `security.mjs:226-230` | Nenhum, o `CREATE IF NOT EXISTS` é idempotente. | Aceitável por instância |
| 16 | `db.mjs:11-12` `singletonDb`/`singletonPath` | conexão SQLite única | `db.mjs:574-594` | Cada processo abre o arquivo; é o próprio acesso ao banco. | M1/M2 (adaptador Postgres troca o driver); não é estado de negócio |
| 17 | `db.mjs:106` `dummyHash` (let) | hash de senha falso para login em tempo constante | `db.mjs:106-108` | Nenhum, valor derivado e descartável. | Aceitável por instância |
| 18 | `secrets.mjs:18` `cachedKey` (let) | chave de cifra lida da env | `secrets.mjs` | Nenhum, desde que todas as instâncias recebam a mesma `PULSO_SECRET_KEY`. | Aceitável por instância (exigir mesma env nas réplicas) |
| 19 | `net-guard.mjs:69` `__netGuardTest` | gancho de teste (DNS falso, IPs liberados) | só testes | Nenhum em produção. | Aceitável por instância |

## Observações

- O limitador de taxa mora em `auth.mjs` (`createRateLimiter`), não em `security.mjs`; o item 4 cobre as quatro instâncias dele.
- `dispatchWebhookEvent` é fire-and-forget (sem timer ou fila local além de `webhooks.mjs:65`, que é o `AbortController` de uma entrega). **Resolvido na M3-T2:** com a fila do app vinculada ao `db`, cada webhook inscrito vira um job `webhook.deliver` (5 tentativas, backoff exponencial); sobrevive a reinício.
- **Novo (M3-T1):** a fila é sempre o pg-boss (o driver `memory`, que servia ao SQLite e aos testes com `db` pronto, saiu na integração da trilha A com a M2-T7; com `db` pronto o app abre a fila pela URL dele). O `setTimeout` de `enqueue` no driver pg-boss só acorda o worker local mais cedo; a durabilidade vem do banco.
- Itens sem tarefa explícita no BACKLOG: **#14 `setupToken`** (decidir no M2/M6 como o SaaS faz o primeiro acesso) e **#16** (coberto só implicitamente pela troca de driver). `#12` depende da M3-T7 para o arquivo, não para o Map.
- Cada limpeza de M3/M5 deve riscar a linha correspondente aqui; a M3-T9 confere o `grep` abaixo contra esta lista (menos o Baileys, que sai na M5).
- **Sessões:** já moram no banco (tabela `sessions`; `getSessionUser` lê e grava `last_seen_at` a cada minuto). Nada a mover para a API sem estado; o `housekeeping` (M3-T8) apaga as vencidas todo dia.

## Conferência da M3-T9 (06/12/2026, branch `saas/m3`)

`grep -n "new Map()" server/*.mjs server/jobs/*.mjs server/data/*.mjs` contra a tabela. O que sobra entre requisições, e por quê:

| Onde | O que é | Por que fica |
|------|---------|--------------|
| `auth.mjs:64` `buckets` | limitador sem `db` | Só scripts e testes de unidade; o app passa o `db` (item 4 resolvido) |
| `datasus.mjs:176` `susDbCache` | conexões abertas de `sus.sqlite` | Conexão, não estado (item 12) |
| `whatsapp.mjs:137` `sessions` e `:640` (`sentIds`, `queues`, `upsertTail`) | sessão Baileys | Itens 6 a 10: saem com o Baileys na M5. Até lá, Baileys só funciona no papel `all` |
| `jobs/boss.mjs:318` `workers` | ids dos workers do pg-boss deste processo | Só para acordar o worker local mais cedo; o job mora no banco |
| `data/pg.mjs:63` `cacheTraducao` | SQL `?` -> `$n` já traduzido | Derivado e imutável, limitado a 2000 entradas |

Os demais resultados são variáveis locais de função (vivem numa requisição): `datasus.mjs:835,968,2549`, `routes-admin.mjs:1012`, `routes-gestao.mjs:153-155`, `routes-growth.mjs:543-545,891-894,2161-2162`, `routes-public.mjs:300,317`, `routes-whatsapp.mjs:761`. Prova automatizada: `scripts/stateless-smoke.mjs` (2 APIs + worker no mesmo banco; `test/stateless-smoke.test.mjs` na suíte).

## Ignorado de propósito

Resultado de `grep -n "new Map()\|new Set()\|setInterval\|setTimeout" server/*.mjs`:

- **Variáveis locais de função** (vivem dentro de uma requisição): `datasus.mjs:811,812,945,2526,2527`, `demo-day.mjs:59`, `routes-admin.mjs:111,1012`, `routes-gestao.mjs:138-141`, `routes-growth.mjs:536-538,884-887,2152-2153`, `routes-public.mjs:300,317`.
- **`new Set()` de acessos por requisição**: `auth.mjs:271,365`, `fila.mjs:463,672`. Ficam em `req`.
- **Timers de socket/timeout da chamada**: `datasus.mjs:380,496,572` (`socket.setTimeout`), `webhooks.mjs:65` (abort de uma entrega), `whatsapp.mjs:95` (`sleep`) e `:713` (timeout de download de mídia, limpo no fim).
- **Constantes imutáveis em escopo de módulo** (`new Set([...])` de roles, status, tipos): `atendimento.mjs:25-26`, `fila.mjs:22,50`, `routes-admin.mjs:40-65,139`, `routes-gestao.mjs:60-63`, `routes-growth.mjs:67-72` etc. Não mudam depois do carregamento.
- Não há `setInterval` em `server/*.mjs`.
