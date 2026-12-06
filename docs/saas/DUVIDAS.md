# Dúvidas adiadas: Pulso SaaS

Cada dúvida tem um **padrão assumido**. A execução segue com ele e não para para perguntar. A coluna **Bloqueia em** diz até quando a resposta precisa chegar: depois desse ponto, trocar de ideia custa retrabalho.

Para responder, escreva a resposta na coluna **Resposta** e registre a mudança no *Registro de decisões* do [BACKLOG](BACKLOG.md).

## Precisam de resposta antes do M5 ou M6

| # | Pergunta | Por que importa | Padrão assumido | Bloqueia em | Resposta |
|---|---|---|---|---|---|
| Q5 | **Evolution API ou WAHA?** | Define o cliente de gateway (M5-T1) | **Evolution API v2** (multi-instância gratuita; no WAHA, multi-sessão exige o plano Plus pago). Versão fixada no compose | M5-T1 || **Sim, Evolution (05/12)** |
| Q4 | **Provedor de e-mail transacional?** (SMTP2GO, como no Bio Leitura? Amazon SES? Resend?) | Cadastro, verificação, redefinição de senha e cobrança dependem dele | SMTP genérico (nodemailer) configurado por env. O código não depende do provedor | M6-T2 em produção | |
| Q15 | **Captcha no cadastro:** Cloudflare Turnstile ou reCAPTCHA? | Proteção contra cadastro em massa | **Turnstile** (gratuito, sem rastreio de anúncios) | M6-T3 | |
| Q8 | **A cobrança é por conta (várias clínicas) ou por clínica?** | Modelo de dados `accounts` e limites | **Por conta**, com limite `clinics` no plano. Cobrar por clínica = plano com `clinics: 1` | M6-T1 | |
| Q17 | **O superadmin pode ver dado clínico?** | LGPD e confiança da clínica | **Não.** Impersonação só com acesso de recepção e prontuário redigido | M6-T9 | |

## Precisam de resposta antes do M7 ou M8

| # | Pergunta | Por que importa | Padrão assumido | Bloqueia em | Resposta |
|---|---|---|---|---|---|
| Q6 | **Planos, preços, limites e dias de trial?** | Seed dos planos e página de venda | 3 planos placeholder (Essencial, Profissional, Agência) com preços `0` até a definição; trial de **14 dias** sem cartão. Tudo editável no superadmin | M7-T1 (estrutura) e M11 (valores) | **Pendente:** os 3 planos seguem com preço `0` ("preço a definir", não contratáveis). O Davi define preços, limites e dias de teste no superadmin antes do go-live (go/no-go 4.2) |
| Q7 | **Política de inadimplência:** carência, somente leitura e prazo até a exclusão depois de cancelar? | Máquina de estados e offboarding | Carência de **7 dias**, depois somente leitura. Cancelado: leitura e exportação por **90 dias**, depois purge (respeitando a Q16) | M7-T6 | |
| Q24 | **Asaas para cobrar a assinatura?** | Cliente de cobrança | **Sim**, mesmo padrão do Bio Leitura | M7-T4 | |
| Q19 | **NFS-e da assinatura:** emitir pelo Asaas? | Obrigação fiscal | Emissão automática configurada no painel do Asaas (sem código) | M11 | |
| Q1 | **Domínio raiz da plataforma?** | Subdomínios, TLS e links | Variável `PULSO_ROOT_DOMAIN`. Em dev, `localhost` (`*.localhost`) | M8-T1 em staging | |
| Q13 | **O DNS do domínio fica no Cloudflare?** | Certificado wildcard por DNS challenge | **Cloudflare** (token de API com permissão de DNS) | M9a-T4 | |
| Q9 | **Oferecer IA incluída** (chave da plataforma, com limite) ou só com a chave da clínica? | Custo e limite por plano | **Só a chave da clínica**, como hoje | M7-T1 | |

## Precisam de resposta antes do M9 (infra, que agora vem depois do M10)

| # | Pergunta | Por que importa | Padrão assumido | Bloqueia em | Resposta |
|---|---|---|---|---|---|
| Q22 | **O KVM 2 tem 4 ou 8 GB?** | Orçamento de RAM (M9a-T3) | **8 GB** (o padrão do KVM 2). Se for 4 GB, o Evolution vai para outro servidor já no go-live | M9a-T1 (confirmado com `free -h`) || **8 GB, 2 vCPU, 100 GB NVMe, 8 TB de banda (05/12)** |
| Q12 | **Swarm + Caddy manual ou Dokploy?** Já existe algo instalado na VPS? | Orquestração e TLS de domínio próprio | **Swarm + Caddy** (o TLS on-demand para domínio próprio é simples no Caddy e complicado no Traefik do Dokploy) | M9a-T3 || **A VPS já tem Coolify. Usar Coolify (spec D15, 05/12)** |
| Q3 | **Object storage:** Cloudflare R2, Backblaze B2 ou Tigris/InstaCloud (usado no Bio Leitura)? | Arquivos e backups | S3 genérico por env. Sugestão: **R2** (sem custo de saída) ou o mesmo do Bio Leitura | M4 em produção e M9b-T1 | |
| Q11 | **Staging na mesma VPS ou separado?** | RAM e risco | **Mesma VPS**, como *environment* `staging` do projeto no Coolify, com limites baixos, até existir o segundo servidor | M9a-T6 | |
| Q14 | **Monitoramento e erros:** UptimeRobot/BetterStack? Sentry ou nada? | Dado de saúde não pode ir para terceiro sem filtro | Monitor externo gratuito em `/api/ready`. **Sem Sentry** até haver decisão (só logs locais) | M9b-T3 | |
| Q21 | **RPO, RTO e retenção de backup?** | Frequência do backup do Coolify | RPO ≤ 1 h (pg_dump horário do Coolify), RTO ≤ 4 h, retenção de 30 dias. PITR fica no M12-T5 | M9b-T1 | |

## Precisam de resposta antes do go-live (M10 ou M11)

| # | Pergunta | Por que importa | Padrão assumido | Bloqueia em | Resposta |
|---|---|---|---|---|---|
| Q2 | **Nome e marca comercial.** "Pulso" e o mascote são do autor original. O MIT cobre o código, não a marca | Risco de marca ao vender | Marca configurável (M11-T1). Nome interno no código continua "pulso" | M11-T1 || **Bio Leitura, com a logo e o ícone do projeto bio_leitura (spec D21, 05/12)** |
| Q16 | **Jurídico:** termos do SaaS, DPA (plataforma como operadora) e retenção do prontuário quando a clínica sai (Lei 13.787/2018 obriga a clínica a guardar 20 anos; o que a plataforma faz?) | Offboarding e purge | Modelos com `[campos]` (M10-T7). Antes do purge, exportação obrigatória entregue à clínica; a plataforma **não** guarda prontuário depois do prazo. **Precisa de advogado** | M10-T4 | |
| Q20 | **Pedágio e links do autor original** (X, deidegraca.com.br) na UI do SaaS? | Experiência e marca | **Remover da UI** e manter `LICENSE` e créditos no repositório | M11-T1 | |
| Q26 | **Quais são as clínicas piloto e qual o prazo desejado?** | Prioridade e escopo do piloto | Sem prazo fixo; a ordem dos marcos segue o mapa | M11-T4 | |
| Q23 | **Clínica de demonstração pública no SaaS?** | Venda | Conta demo somente leitura no site da plataforma, recriada toda noite | M8-T6 | **Padrão alterado (06/12, revisão M11):** com `PULSO_SAAS=1` não há demo. O seed das clínicas de exemplo e a chave de API demo só rodam com `PULSO_DEMO=1` explícito, e o boot desativa a chave demo que sobrar. A demo pública somente leitura, recriada toda noite, fica para depois do go-live (sem tarefa ainda) |
| Q28 | **Qual a relação com o app Bio Leitura que já existe** (Next.js, leitura de exames)? Mesmo domínio? Mesmas contas? Um substitui o outro? | Domínio raiz, cadastro e cobrança podem colidir | Sistemas **separados** com a mesma marca. Domínio próprio para este (Q1), sem compartilhar contas nem cobrança. Integrar a leitura de exames fica fora do escopo | M8-T1 | |
| Q29 | **Aplicar a paleta e a identidade visual do Bio Leitura no painel**, ou só nome, logo e ícone? | Escopo da M0-T4 | **Só nome, logo e ícone.** A paleta atual (DESIGN.md) fica | M0-T4 | |
| Q30 | **Pagamento manual repetido por clique duplo:** aceitar o risco ou exigir chave de idempotência da tela? | Hoje dois envios idênticos e rápidos geram duas entradas no caixa (já era assim antes do SaaS); o botão fica desabilitado durante o envio | Aceitar por ora. A chave de idempotência fica na M12-T6 | M12 | |
| Q31 | **Etapa do paciente ao aceitar proposta pelo link público:** hoje grava `active_patient`, que não existe no funil (o aceite pelo painel usa `em_tratamento`) | O paciente some das colunas do CRM depois do aceite público (já era assim antes do SaaS) | Trocar para `em_tratamento` numa correção à parte, migrando os registros `active_patient` existentes | M3 (antes das migrações de dados no Postgres) | **Resolvida (06/12, revisão M11):** o aceite público usa `em_tratamento` com a regra do painel (`server/funil.mjs`: só promove, passagem no histórico); a migração `20261206T7002_etapa_aceite_publico` passa os `active_patient` antigos (etapa e histórico) para `em_tratamento`. O agendamento pelo site ainda grava `scheduled`/`contacted`, também fora do funil: fica para decisão à parte |
| Q32 | **Etapas do agendamento pelo site fora do funil:** o agendamento público grava `scheduled` (e o paciente que já era lead pode ficar em `contacted`), etapas que não existem no funil do CRM (`server/funil.mjs`) | Quem agenda pelo site não aparece nas colunas do CRM (já era assim antes do SaaS) | Mapear para `agendado` com uma migração de dados, como na Q31 (`scheduled` e `contacted` viram `agendado`, com passagem no histórico), e o agendamento público passa a gravar `agendado`. **Ainda não aplicado:** espera o Davi | M11-T4 (piloto) | |

## Decididas pelo padrão (só mudam se você pedir)

| # | Pergunta | Padrão |
|---|---|---|
| Q10 | Manter compatibilidade com instalação local (SQLite) do upstream? | **Não.** Fork só SaaS (spec D17). Correções do upstream entram por cherry-pick |
| Q18 | Importar clínicas que já usam o Pulso self-hosted? | Fora do escopo |
| Q25 | Retenção das mídias do WhatsApp? | Igual à da conversa (vida da conta) |
| Q27 | Avisos de cobrança pelo WhatsApp da plataforma? | Não; só e-mail |
