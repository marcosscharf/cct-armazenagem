# cct-armazenagem

Automação da solicitação de cálculo de armazenagem para cargas aéreas de
importação (RioGaleão e Guarulhos).

## Fluxo

1. Portal Único Siscomex notifica (webhook) quando a carga é vinculada ao
   documento de saída (evento `ccti-vinc-docto-saida`), o que acontece
   imediatamente ao registrar a DUIMP.
2. Este serviço recebe a notificação, pega o número da DUIMP, busca a capa e
   os itens da DUIMP, descobre o AWB (Conhecimento de Embarque) e busca os
   dados de carga no CCT (via API do Portal Único, autenticando com Chave de
   Acesso).
3. Monta e envia por e-mail a solicitação, com os documentos em anexo, para
   o destino correspondente ao recinto da carga (ver "Roteamento por
   recinto" abaixo). Em produção via
   Microsoft Graph (`MAIL_PROVIDER=graph`); para testar localmente sem
   depender do app registration, dá para usar SMTP genérico
   (`MAIL_PROVIDER=smtp`, ex: Gmail com senha de app).

## Status / pontos em aberto

Confirmado via testes reais (curl + inspeção de rede do navegador):

- Autenticação: `POST {authBaseUrl}/api/autenticar/chave-acesso` com headers
  `Client-Id`/`Client-Secret`/`Role-Type: IMPEXP`.
- Sessão: os módulos de negócio (duimp/ccta) **não** usam
  `Authorization: Bearer` — usam cookie `JWTPCMX_USR` (JWT do header
  `Set-Token`) + header `X-Csrf-Token`.
- Capa da DUIMP: `GET /duimp/api/duimp/{numeroDuimp}/consulta?cache=true` —
  payload real confirmado. O AWB vem em `documentosInstrucao` (item com
  `tipo.codigo === "30"`, palavra-chave "Número"). O campo
  `informacaoComplementar` já traz um resumo textual completo (fatura,
  conhecimento, valores, tributos, despachantes).
- Evento gatilho: `dimp-registro-import` (resultado da solicitação de
  registro de uma DUIMP) — já inscrito no Portal Único do usuário.
- CCT: `GET /ccta-backend/api/carga/consulta/{numeroAwb}?situacao=A` retorna
  um array de cargas, cada uma com o campo `idCarga`; `GET
  /ccta-backend/api/carga/{idCarga}/extrato` emite o PDF do extrato do
  conhecimento de carga (usado como anexo do e-mail).
- Itens da DUIMP: `GET /duimp/api/duimp/extrato/{numeroDuimp}/{versaoDuimp}/itens`
  — traz produto, NCM, fabricante, exportador e tributos por item, com o
  mesmo retry automático de faixa de itens usado no endpoint de capa.
- Extrato da DUIMP: **não existe endpoint de servidor que gere PDF** — o
  botão "Gerar Extrato" na tela monta o PDF no navegador (client-side), a
  partir dos mesmos dados da capa + itens. Por isso o anexo de extrato da
  DUIMP no e-mail é gerado localmente (`src/portalUnico/duimpExtratoPdf.ts`,
  via `pdfkit`), replicando o layout do PDF oficial: Identificação, Carga,
  Histórico e uma página por item (produto, fabricante, exportador,
  tributos).

### Reconhecendo o que é despacho nosso

O Portal Único mostra DUIMPs de clientes cujo despacho é feito por outra
pessoa, não só as que o usuário registrou — sem filtro, a automação pediria
cálculo de armazenagem para processos de terceiros. Três critérios
resolvem isso, em **OU** (basta um bater):

- `PUCOMEX_MARCADOR_DESPACHO_PROPRIO` (padrão `NCX ADUANA`) — procurado no
  texto de `informacaoComplementar`. **É o critério principal**: a Nicomex
  inclui uma linha padrão ("DECLARACAO DE IMPORTACAO REGISTRADA POR NCX
  ADUANA GESTAO ADUANEIRA...") em toda DUIMP que monta, independentemente
  de quem aperta o botão de registrar.
- `PUCOMEX_CPFS_RESPONSAVEIS_AUTORIZADOS` — comparado com
  `responsavelRegistroNumero` da capa: a DUIMP foi registrada por um
  despachante da casa.
- `PUCOMEX_CNPJS_IMPORTADORES_AUTORIZADOS` — comparado com o CNPJ do
  importador.

Os dois últimos são redes de segurança, para o caso de o texto padrão
faltar em alguma DUIMP. Com os três vazios, não há filtro (não recomendado
em produção).

Por que o marcador de texto é o melhor critério: há clientes que registram
a DUIMP no CPF do próprio dono da empresa (o processo é montado aqui, mas
assinado com o certificado deles). Filtrar por CPF descartaria esses
processos, e filtrar por CNPJ do importador exige cadastrar cliente a
cliente — além de ser mais amplo do que se quer, já que aceitaria também
uma DUIMP daquele importador registrada por outro despachante.

### Roteamento por recinto

Para onde vai cada solicitação depende do recinto aduaneiro da DUIMP
(campo `urfDespacho.codigo` da capa). A tabela fica em
`src/mail/rotas.ts`:

| Recinto | Destino | Quem recebe | Abertura do e-mail |
|---|---|---|---|
| `0717700` — Galeão (RJ) | `MAIL_TO_GALEAO` | tarifação do terminal, que faz o cálculo | "Prezados," / "Solicitamos o cálculo de armazenagem referente à carga abaixo:" |
| `0817600` — Guarulhos (SP) | `MAIL_TO_GUARULHOS` | representante da Nicomex em SP, que solicita o DAI ao GRU | "Olá Marcos," / "Segue documentação para envio do DAI" |

Assunto, anexos, dados da carga, linha de CNPJ pagador e assinatura são
iguais nos dois casos — muda só a saudação, a linha de abertura e o
destinatário.

Essa tabela é também **o filtro de recinto**: DUIMP cujo recinto não esteja
nela é ignorada (o Portal Único mostra processos de vários aeroportos, e
antes de existir esse filtro qualquer um deles dispararia e-mail para a
tarifação errada). Antes havia uma lista separada em
`PUCOMEX_CODIGOS_RECINTO_AUTORIZADOS`, que precisava ser mantida em
sincronia com os destinos — acrescentar um aeroporto num lugar e esquecer
no outro fazia a automação parar de disparar em silêncio. Com fonte única
isso não acontece.

Para acrescentar um aeroporto: uma entrada na tabela + a variável de
ambiente com os destinatários.

### Envio duplicado

O Portal Único dispara um evento de vinculação **a cada tentativa de
registro** da DUIMP. Quando o registro falha e é repetido, a carga é
vinculada e desvinculada várias vezes em poucos minutos. Observado em
produção no histórico de uma DUIMP:

```
12:43  Carga Vinculada / Carga Desvinculada
12:45  Carga Vinculada / Carga Desvinculada
12:46  Carga Vinculada / Carga Desvinculada
12:53  Declaração registrada   <- registro efetivo
12:53  Carga Vinculada
```

Como cada evento insiste por ~9 minutos esperando a DUIMP ficar
consultável, três deles alcançaram as 12:53 e **enviaram três e-mails
idênticos** para o RioGaleão.

Duas peças resolvem isso:

- `duimpsEnviadas.ts` guarda em arquivo (`dados/duimps-enviadas.txt`) as
  DUIMPs já enviadas, e bloqueia novo envio dentro de uma janela de 6 horas
  (`DUIMPS_ENVIADAS_JANELA_HORAS`). Em arquivo, e não só em memória, para
  sobreviver a um deploy no meio da janela.
- Uma **fila por DUIMP** em `solicitarCalculoArmazenagem.ts`, que processa
  eventos da mesma DUIMP em sequência. Sem ela a checagem não adiantaria:
  os quatro eventos esperariam o registro simultaneamente, todos veriam
  "ainda não enviada" e todos mandariam e-mail.

A janela não é "para sempre" de propósito — uma retificação posterior pode
religar a carga, e aí um novo pedido faz sentido. Entre os dois erros
possíveis, deixar de enviar é pior que enviar duas vezes.

Formato do assunto do e-mail ajustado ao padrão exigido pelo terminal do
RioGaleão: `DUIMP {número} // {nome do importador} ({referência Nicomex}) //
SOLICITAÇÃO DE CÁLCULO` (ex: `DUIMP 25BR0000177129-0 // PERENCO
(A25-PER-014970) // SOLICITAÇÃO DE CÁLCULO`). A referência interna Nicomex
não é um campo estruturado no Portal Único — é extraída da linha
`REFERENCIA.......: A26-NXT-016599` que o despachante inclui no texto de
`informacaoComplementar` ao registrar a DUIMP.

Também implementado: para clientes cuja fatura de armazenagem deve sair
contra um CNPJ diferente do CNPJ do importador na DUIMP (ex: PERENCO), o
corpo do e-mail inclui a linha "CNPJ pagador {cnpj}" — mapeamento
configurável em `PUCOMEX_CNPJ_PAGADOR_OVERRIDES`.

Também confirmado direto na tela "Inclusão de Assinatura de Eventos" do
Portal Único (Sistema: Declaração Única de Importação → Evento:
`dimp-registro-import`, descrição "Resultado da solicitação de registro de
uma Duimp"): o formulário de inscrição tem os campos "Endereço webhook",
"Chave secreta" e "Chave de autenticação". Pelos tooltips desses dois
últimos campos, a "Chave secreta" configurada na inscrição é enviada de
volta no header `Secret` de cada chamada de notificação (é o que o
`webhookRouter.ts` valida); a "Chave de autenticação" é opcional, pensada
pra mecanismos padrão tipo HTTP Basic Authentication, enviada no header
`Authorization` — não usada por enquanto.

Confirmado na documentação oficial (páginas "Notificação de eventos push" e
"Duimp - Eventos de interesse dos intervenientes privados"):

- **Infraestrutura**: o endpoint receptor precisa aceitar HTTPS na porta
  443/tcp, TLS mínimo 1.2. As chamadas chegam só a partir dos IPs
  `161.148.0.0/16`, `189.9.0.0/16` e `200.198.192.0/18` — dá pra restringir
  o Security Group a essas faixas em vez de `0.0.0.0/0`, se quiser reforçar
  a segurança (não é obrigatório, já que o header `Secret` já protege o
  endpoint).
- **Timeout de 3500ms**: acima disso o Portal Único considera erro de
  envio. Por isso `webhookRouter.ts` responde 200 imediatamente após
  validar a chamada (`Secret` + `event-type`), e todo o processamento
  pesado (chamadas de API, geração de PDF, envio de e-mail) roda em
  segundo plano — não dá mais pra usar o status HTTP de resposta pra
  sinalizar falha de processamento pro Portal Único, então erros nessa
  etapa só ficam logados no servidor (não há reenvio automático nesse
  caso).
- **Identificador do evento**: vem no header `event-type` da requisição,
  não no corpo — o campo `evento` no corpo é só uma descrição textual (ex:
  `["Solicitação de Registro"]`), não o id técnico da subscrição.
- **Formato real do payload** do evento `dimp-registro-import` (sem
  wrapper, campos direto na raiz): `identificacao.numero` (número da
  DUIMP, usado como gatilho), `identificacao.versao`, `niImportador`,
  `situacaoDuimp`, `registroIniciado`, `code`, `message`, `dataEvento`,
  `diagnostico`, `linkConsulta`. Corrigido em `webhookTypes.ts` e
  `solicitarCalculoArmazenagem.ts` (antes assumia um wrapper `payload` e
  campo `numeroDuimp`, que não existem no formato real).
- Assinaturas são excluídas automaticamente após 30 dias só com falha na
  entrega (consultável com `exibirInativos=true`).
- **API externa de gestão de webhooks** (`/portal/api/ext/webhook`): usa
  autenticação diferente dos endpoints internos de tela. Aqui funciona
  `Authorization: <token do header Set-Token>` + `X-CSRF-Token` — **sem** o
  prefixo `Bearer` (com Bearer retorna `PUCX-ER0201`, "token não passou na
  verificação de formato"). Já os módulos de negócio (`/duimp`,
  `/ccta-backend`) usam cookie `JWTPCMX_USR` + `X-Csrf-Token`. Útil para
  listar assinaturas e ver `dataUltimoSucesso` de cada uma.

## Escolha do evento gatilho

O gatilho é **`ccti-vinc-docto-saida`** ("Vinculação de documento de saída",
Sistema: Controle de Carga e Trânsito), não `dimp-registro-import` como
planejado inicialmente. Motivo:

- Só é permitida **uma assinatura por evento** por usuário (o Portal Único
  barra a inclusão: "Já existe uma assinatura para esse evento. Você deve
  usar o serviço de edição").
- O `dimp-registro-import` do usuário já tinha uma assinatura ativa desde
  dez/2024 apontando para um endpoint de terceiros
  (`pkd0aa0ofj.execute-api.us-east-1.amazonaws.com`). A consulta de
  assinaturas (`GET /portal/api/ext/webhook`) mostrou `dataUltimoSucesso`
  no mesmo dia da verificação — ou seja, integração **viva e em uso**, que
  seria quebrada se a URL fosse repontada.
- O `ccti-vinc-docto-saida` não tinha assinatura nenhuma, então pôde ser
  incluído sem afetar nada existente. Semanticamente é até melhor:
  representa "DUIMP registrada **e vinculada à carga**", não só
  "registrada".

O código suporta os dois eventos (`webhookTypes.ts`) — se um dia a
assinatura de `dimp-registro-import` ficar livre, basta trocar
`PUCOMEX_WATCHED_EVENT_IDS`.

**Extração do número da DUIMP nesse evento**: os nomes reais dos campos do
payload ainda não foram observados (a Caixa de Mensagens do Portal Único
mostra os dados já renderizados: "Tipo do documento de saída: DUIMP",
"Número do documento de saída: 26BR0001338512-8", "Identificação da carga",
"CNPJ do responsável pelo envio do arquivo HAWB"). Por isso a extração
procura pelo **formato** do número (`\d{2}BR\d{11}` após remover
pontuação), varrendo o payload recursivamente, em vez de depender de um
nome de campo. Isso é resiliente a qualquer nomenclatura e ainda resolve o
filtro DI vs DUIMP de graça: número de DI tem 10 dígitos e não casa com o
padrão, então vinculações de DI são ignoradas automaticamente. O
`webhookRouter.ts` loga o payload cru de todo evento recebido, para
permitir ajustar a extração com precisão quando o primeiro evento real
chegar.

**Corrida entre a vinculação da carga e o registro da DUIMP**: observado em
produção que o evento pode chegar alguns segundos antes de a DUIMP ficar
consultável (vinculação às 17:44:32, consulta recusada com `DIMP-ER0102 -
Duimp não registrada` às 17:44:39; outra DUIMP no mesmo dia passou sem
problema). Por isso `getDuimpCapaQuandoRegistrada` repete a consulta com
esperas crescentes (15s, 30s, 1min, 2min, 5min — ~9 minutos no total) ao
receber esse erro específico. Como o processamento roda em segundo plano,
essa espera não afeta o Portal Único.

**Falhas passageiras do Portal Único**: todas as chamadas (leitura da
DUIMP, itens, busca da carga no CCT, extrato do CCT) passam por
`comRetentativas`, que repete com as mesmas esperas quando o Portal Único
responde 5xx ou a conexão cai. Antes isso só valia para a leitura da DUIMP,
e um `503` no extrato do CCT fez uma solicitação se perder. Como o Portal
Único não reenvia a notificação depois que respondemos 200, desistir de uma
falha passageira em qualquer etapa perde o e-mail de vez.

**Login compartilhado**: o Portal Único recusa um segundo login em menos de
60 segundos (`PLAT-ER2033`). Quando a sessão expirava, as chamadas que o
workflow faz em paralelo pediam login cada uma e a segunda era recusada —
três solicitações perdidas assim. Agora um login em andamento é
compartilhado por todas as chamadas que precisarem de sessão, e um
`PLAT-ER2033` ainda assim recebido (a mesma Chave de Acesso usada em outro
lugar, por exemplo) gera espera e nova tentativa.

**Data e hora nos logs**: `src/carimboDeHora.ts` prefixa cada linha do
`out.log` e do `err.log` com data e hora de Brasília
(`[2026-11-05 14:32:10]`), o que permite filtrar por dia com
`Select-String "2026-11-05"`.

**Notificações compactadas com Brotli**: a partir de novembro/2026 o Portal
Único passou a mandar o corpo das notificações com `Content-Encoding: br`. O
`express.json()` do Express 4 (body-parser 1.x) só entende gzip e deflate, e
recusava a chamada com 415 antes do nosso código — o evento nem aparecia no
`out.log`, só um `unsupported content encoding "br"` genérico no `err.log`,
e as solicitações se perdiam. O serviço passou a usar body-parser 2.x, que
entende br. Uma requisição recusada nessa etapa agora gera uma linha só no
`err.log`, com o `content-encoding` e o `content-type` recebidos, para que
uma próxima mudança de formato seja identificada de imediato.

**Alertas de falha por e-mail** (`src/alertas.ts`, destinatários em
`MAIL_ALERTA`): uma falha não avisa ninguém por si só — a solicitação
simplesmente não chega ao terminal, e as investigações de novembro/2026
começaram por alguém sentir falta de um e-mail. Dois tipos de alerta:

- **Uma DUIMP falhou** depois das novas tentativas. Se a falha veio depois
  dos filtros, o alerta diz que a DUIMP é comprovadamente de vocês e para
  onde iria ("Solicitação NÃO enviada"); se veio ao ler a DUIMP, diz que não
  deu para saber ("Falha ao ler"). Traz o comando de reenvio pronto.
  "Duimp não registrada" não gera alerta: o registro gera uma nova
  vinculação de carga, que processa a DUIMP.
- **O Portal Único mandou uma notificação ilegível** — recusada antes de se
  saber a DUIMP. Foi o caso do Brotli: um alerta por DUIMP não teria
  disparado. Só dispara quando a chamada traz a chave secreta certa, para
  que robôs da internet batendo no endpoint público não virem e-mail.

O mesmo problema avisa no máximo uma vez por hora (seis horas para a mesma
DUIMP), e o aviso seguinte informa quantas ocorrências ficaram sem aviso.

**Monitor da assinatura** (`src/monitorAssinatura.ts`): os dois tipos acima
dependem de a notificação chegar. Em 30/11/2026 ela não chegou por dois
motivos que nenhum alerta pegava — a assinatura foi excluída para dar lugar
à do DuimpWeb (o Portal Único só aceita uma por evento para cada login) e
uma entrega foi barrada pelo firewall do Serpro (HTTP 403 do McAfee Web
Gateway). Por isso, um minuto após subir e depois a cada
`MONITOR_ASSINATURA_MINUTOS` (padrão 60), o serviço consulta a API de
webhooks do Portal Único e:

- se não há assinatura ativa do evento apontando para `PUCOMEX_WEBHOOK_URL`,
  avisa (no máximo a cada 6h), dizendo para onde o evento está indo agora;
- se há falhas de entrega novas no dia, avisa (no máximo a cada hora) com o
  motivo e o comando de reenvio de cada DUIMP que estava nelas;
- se tudo está certo, só registra uma linha `Monitor: ...` no `out.log`.

Esses três avisos técnicos — e o de notificação ilegível — vão para
`MAIL_ALERTA_TECNICO` (ou `MAIL_ALERTA`, se vazio). O de DUIMP que falhou
continua indo para `MAIL_ALERTA`, porque quem resolve é a equipe, reenviando.
`PUCOMEX_WEBHOOK_URL` vazio desliga o monitor.

**AWB da DUIMP não encontrado no CCT**: o AWB vem de um campo digitado na
DUIMP e pode ter erro. Observado em produção: duas DUIMPs com AWB master
`0012794574A` e `0570595214A`, enquanto o evento de vinculação trazia
`001-27945746` e `057-05952144` (último dígito trocado por "A"). Como o
evento `ccti-vinc-docto-saida` vem do próprio CCT, o `identificacaoCarga`
dele é tentado quando o CCT não conhece o AWB da DUIMP — primeiro como veio
e depois só com os dígitos, que é como o CCT aceita AWB master. O e-mail
sai com o número que o CCT reconheceu. Só "carga não encontrada" leva ao
próximo número; uma falha do Portal Único é repetida normalmente, sem
trocar de número.

**Nota**: o ambiente onde este projeto é desenvolvido bloqueia acesso de
rede a `portalunico.siscomex.gov.br` — os testes acima foram feitos rodando
os comandos manualmente na máquina do usuário, não automatizados aqui. Todo
teste de ponta a ponta (`npm run dev` de verdade) precisa rodar numa máquina
com acesso normal à internet.

## Setup local

```bash
npm install
cp .env.example .env   # preencher com as credenciais reais
npm run dev
```

O servidor sobe em `http://localhost:3000`. Endpoint de saúde: `GET /health`.

Para testar o fluxo Portal Único → anexos sem enviar nada ainda, deixe
`DRY_RUN=true` no `.env` — o e-mail não é enviado de verdade, só logado no
console (destinatário, assunto, nome/tamanho dos anexos).

### Testando o envio de verdade sem o Graph (Gmail)

Antes de ter o app registration do Microsoft Graph pronto, dá para testar o
envio de verdade (recebendo o e-mail na sua própria caixa) usando SMTP com
uma conta pessoal do Gmail:

1. Ative a verificação em duas etapas na sua conta Google (se ainda não
   tiver).
2. Gere uma "senha de app" em
   https://myaccount.google.com/apppasswords (escolha qualquer nome, ex:
   "cct-armazenagem").
3. No `.env`:
   ```
   MAIL_PROVIDER=smtp
   SMTP_HOST=smtp.gmail.com
   SMTP_PORT=465
   SMTP_USER=seu-email@gmail.com
   SMTP_PASS=<a senha de app gerada, sem espaços>
   MAIL_TO_TARIFACAO=seu-email@gmail.com
   DRY_RUN=false
   ```
4. Roda o teste do webhook normalmente (seção abaixo) — o e-mail deve
   chegar na sua caixa de verdade, com os dois anexos.

Se der erro `self-signed certificate in certificate chain`, é rede
corporativa (antivírus/proxy) interceptando TLS — adicione no `.env`:
```
SMTP_TLS_REJECT_UNAUTHORIZED=false
```
(só para teste local; nunca em produção).

Depois que o app registration do Graph estiver pronto, é só trocar
`MAIL_PROVIDER=graph` e preencher `GRAPH_*`/`MAIL_FROM` — nenhuma mudança de
código necessária.

### Testando o webhook localmente

O Portal Único precisa conseguir chamar um endpoint HTTPS público. Para
testar localmente antes de ter um servidor:

```bash
npx ngrok http 3000
```

Use a URL HTTPS gerada pelo ngrok (`https://xxxx.ngrok.app/webhooks/portal-unico`)
ao inscrever o webhook na API do Portal Único. Depois, para produção, troque
por um domínio/servidor fixo — o código não muda, só a URL registrada na
inscrição e as variáveis de ambiente.

### Simulando um evento manualmente

```bash
curl -X POST http://localhost:3000/webhooks/portal-unico \
  -H "Content-Type: application/json" \
  -H "Secret: $PUCOMEX_WEBHOOK_SECRET" \
  -H "event-type: ccti-vinc-docto-saida" \
  -d '{
    "tipoDocumentoSaida": "DUIMP",
    "numeroDocumentoSaida": "26BR0001174268-3",
    "identificacaoCarga": "4685125841",
    "dataVinculacao": "2026-08-03T15:44:08-0300"
  }'
```

Os nomes de campo acima são um chute (o payload real ainda não foi
observado), mas isso não impede o teste: a extração procura pelo formato do
número da DUIMP em qualquer lugar do payload, não por nome de campo.

## Deploy

Build de produção:

```bash
npm run build
npm start
```

Funciona como processo Node comum atrás de qualquer proxy HTTPS (nginx,
Azure App Service, Azure Functions com um adapter, etc.) — sem dependência
de nenhum serviço específico da nuvem.

## Produção — onde roda e como mexer

Em produção desde agosto/2026, processando DUIMPs reais.

### Infraestrutura

| | |
|---|---|
| Servidor | VM Windows no **Amazon Lightsail** (não aparece no console do EC2) |
| IP | `3.219.39.52` — **estático**, confirmado com a Diversa Tecnologia |
| Conta AWS | `595609666476`, região `us-east-1` (administrada pela Diversa) |
| Domínio | `cct-armazenagem.nicomex.com.br` (registro A no DNS da Nicomex) |
| Pasta | `C:\apps\cct-armazenagem` |

A mesma VM hospeda o dashboard da equipe (portas 8080/8440) e um Postgres
(5432) — aplicações independentes desta.

### Serviços do Windows (via NSSM, em `C:\nssm\nssm.exe`)

- **`cct-armazenagem`** — o serviço Node, escutando em `localhost:3000`.
  Registrado com o caminho completo do `node.exe`, então funciona
  independentemente do PATH.
- **`caddy`** — proxy HTTPS na 443, repassa para a 3000. Obtém e renova o
  certificado Let's Encrypt sozinho (config em `C:\caddy\Caddyfile`).
  Precisa da porta 80 aberta para a renovação automática.

Portas 80 e 443 liberadas no firewall do Lightsail e no do Windows. O
Portal Único só chama a partir de `161.148.0.0/16`, `189.9.0.0/16` e
`200.198.192.0/18`.

### Operações comuns

```powershell
# Acompanhar em tempo real
Get-Content C:\apps\cct-armazenagem\logs\out.log -Wait

# Ver falhas (uma linha por erro)
Get-Content C:\apps\cct-armazenagem\logs\err.log -Tail 30

# Atualizar o código
cd C:\apps\cct-armazenagem
git pull origin main
npm run build
C:\nssm\nssm.exe restart cct-armazenagem

# Estado dos serviços
Get-Service cct-armazenagem, caddy
```

Depois de qualquer alteração no `.env`, é preciso reiniciar o serviço — ele
lê a configuração só na inicialização.

### Assinatura do webhook

Registrada no Portal Único em Sistema **Controle de Carga e Trânsito**,
evento **`ccti-vinc-docto-saida`**, apontando para
`https://cct-armazenagem.nicomex.com.br/webhooks/portal-unico`. A chave
secreta cadastrada lá tem que ser idêntica ao `PUCOMEX_WEBHOOK_SECRET` do
`.env`.

Atenção: o Portal Único **exclui a assinatura automaticamente** se, por 30
dias corridos, só houver falha na entrega. Se o serviço ficar fora do ar
por muito tempo, vale conferir se a assinatura continua ativa.

O monitor da assinatura (ver acima) confere isso sozinho a cada hora. Não
exclua nem recrie assinaturas desse evento para outro sistema com o mesmo
login: só uma fica ativa, e a outra para de receber.

### Envio de e-mail

Microsoft Graph (`MAIL_PROVIDER=graph`), remetente `dad@nicomex.com.br`.
O app registration no Entra ID tem permissão de aplicativo `Mail.Send`,
restrita a essa única caixa por uma `ApplicationAccessPolicy`.

> ⚠️ **O segredo do cliente expira em 20/08/2028.** Quando vencer, o envio
> para de funcionar sem aviso prévio (as falhas aparecem no `err.log`, mas
> nenhum e-mail é enviado avisando). É preciso gerar um novo segredo no
> Entra ID e atualizar `GRAPH_CLIENT_SECRET` no `.env`.
