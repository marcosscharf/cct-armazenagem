import { config } from "./config";
import { enviarEmailSimples } from "./mail";
import { dataHoraBrasilia } from "./carimboDeHora";
import { descreverErro } from "./portalUnico/erros";
import { formatarNumeroDuimp } from "./portalUnico/format";
import { ehDuimpAindaNaoRegistrada } from "./portalUnico/client";

/**
 * Alertas por e-mail quando o serviço deixa de fazer o seu trabalho.
 *
 * Por que existe: uma falha aqui não avisa ninguém — a solicitação
 * simplesmente não chega ao terminal. As duas investigações de novembro/2026
 * começaram por alguém sentir falta de um e-mail, e numa delas cinco dias de
 * notificações tinham sido recusadas (o Portal Único passou a compactar o
 * corpo com Brotli). Os alertas vão para `MAIL_ALERTA`.
 */

const UMA_HORA_MS = 60 * 60 * 1000;
const SEIS_HORAS_MS = 6 * UMA_HORA_MS;

const RODAPE =
  "\n\n--\nAviso automático do cct-armazenagem. Detalhes no servidor, em " +
  "C:\\apps\\cct-armazenagem\\logs\\err.log";

/**
 * Último aviso enviado por tipo de problema, para não encher a caixa: uma
 * pane do Portal Único pode gerar dezenas de falhas iguais em minutos. O
 * aviso seguinte informa quantas ocorrências ficaram sem aviso no meio.
 */
const avisosRecentes = new Map<string, { enviadoEm: number; semAviso: number }>();

/** Alertas operacionais: uma DUIMP específica não saiu. */
function destinatariosOperacionais(): string[] {
  return config.mail.alerta;
}

/**
 * Alertas técnicos: algo na infraestrutura está impedindo tudo de funcionar
 * (assinatura, entregas, formato das notificações). Sem MAIL_ALERTA_TECNICO,
 * vão para os mesmos destinatários dos operacionais.
 */
function destinatariosTecnicos(): string[] {
  return config.mail.alertaTecnico.length > 0 ? config.mail.alertaTecnico : config.mail.alerta;
}

function avisar(para: string[], chave: string, intervaloMs: number, assunto: string, texto: string): void {
  if (para.length === 0) {
    return;
  }

  const anterior = avisosRecentes.get(chave);
  if (anterior && Date.now() - anterior.enviadoEm < intervaloMs) {
    anterior.semAviso += 1;
    return;
  }
  avisosRecentes.set(chave, { enviadoEm: Date.now(), semAviso: 0 });

  const repeticoes = anterior?.semAviso
    ? `\n\nO mesmo problema ocorreu mais ${anterior.semAviso} vez(es) desde o aviso anterior, sem novo aviso.`
    : "";

  // Um alerta que falha não pode derrubar nada nem virar outro alerta: só
  // fica no err.log. (Se o próprio envio de e-mail estiver quebrado — o
  // segredo do Entra ID vencido, por exemplo — é por aqui que aparece.)
  enviarEmailSimples({
    para,
    assunto: `[cct-armazenagem] ${assunto}`,
    texto: texto + repeticoes + RODAPE,
  }).catch((err) => {
    console.error(`Não foi possível enviar o alerta "${assunto}": ${descreverErro(err)}`);
  });
}

/**
 * Uma DUIMP não pôde ser processada mesmo depois das novas tentativas.
 *
 * `destino` só vem preenchido quando a falha aconteceu depois dos filtros —
 * aí a DUIMP é comprovadamente de vocês e o e-mail não saiu. Sem destino, a
 * falha foi ao ler a DUIMP e não dá para saber se ela era de vocês.
 *
 * "Duimp não registrada" não gera alerta: quando o registro sai, o Portal
 * Único manda uma nova vinculação de carga e a DUIMP é processada por ela.
 */
export function alertarFalhaDuimp(falha: {
  numeroDuimp: string;
  causa: unknown;
  destino: string | null;
  identificacaoCarga: string | null;
}): void {
  if (ehDuimpAindaNaoRegistrada(falha.causa)) {
    return;
  }

  const numero = formatarNumeroDuimp(falha.numeroDuimp);
  const assunto = falha.destino
    ? `Solicitação NÃO enviada: DUIMP ${numero} (${falha.destino})`
    : `Falha ao ler a DUIMP ${numero}`;
  const situacao = falha.destino
    ? `A DUIMP é de vocês e a solicitação iria para ${falha.destino}. O e-mail NÃO foi enviado.`
    : "A falha aconteceu ao ler a DUIMP, antes de o sistema conferir se ela é de vocês. " +
      "Se for de outro despachante ou de outro aeroporto, não há nada a fazer. " +
      "Se for de vocês, o e-mail NÃO foi enviado.";

  const corpoDoEvento = JSON.stringify({
    tipoDocumentoSaida: "DUIMP",
    numeroDocumentoSaida: falha.numeroDuimp,
    ...(falha.identificacaoCarga ? { identificacaoCarga: falha.identificacaoCarga } : {}),
  });

  avisar(
    destinatariosOperacionais(),
    `duimp:${falha.numeroDuimp}`,
    SEIS_HORAS_MS,
    assunto,
    `A automação não conseguiu processar a DUIMP ${numero}.\n\n` +
      `Quando: ${dataHoraBrasilia()}\n` +
      `Motivo: ${descreverErro(falha.causa)}\n\n` +
      `${situacao}\n\n` +
      "O sistema repete sozinho as falhas passageiras antes de desistir. Para reenviar " +
      "depois que o problema passar, rode na VM, no PowerShell:\n\n" +
      "$cfg = @{}; Get-Content C:\\apps\\cct-armazenagem\\.env | ForEach-Object { " +
      "if ($_ -match '^\\s*([A-Z_]+)=(.*)$') { $cfg[$Matches[1]] = $Matches[2].Trim() } }\n\n" +
      'Invoke-RestMethod -Method POST -Uri "http://localhost:3000/webhooks/portal-unico" ' +
      '-ContentType "application/json" -Headers @{ "Secret" = $cfg.PUCOMEX_WEBHOOK_SECRET; ' +
      `"event-type" = "ccti-vinc-docto-saida" } -Body '${corpoDoEvento}'`,
  );
}

/**
 * O Portal Único mandou uma notificação que o serviço não conseguiu ler —
 * recusada antes de se saber de qual DUIMP se trata. Enquanto durar, nada é
 * processado. Foi o que aconteceu quando o Portal Único passou a compactar o
 * corpo com Brotli: um alerta de "DUIMP falhou" não teria disparado.
 */
export function alertarNotificacaoRecusada(motivo: string, detalhes: string): void {
  avisar(
    destinatariosTecnicos(),
    `recusa:${motivo}`,
    UMA_HORA_MS,
    "Notificações do Portal Único estão sendo recusadas",
    "O serviço recebeu uma notificação do Portal Único e não conseguiu lê-la. Enquanto " +
      "isso continuar, nenhuma DUIMP é processada e nenhum e-mail é enviado aos terminais.\n\n" +
      `Quando: ${dataHoraBrasilia()}\n` +
      `Motivo: ${motivo}\n` +
      `Detalhes: ${detalhes}\n\n` +
      "Isso costuma indicar uma mudança no formato das notificações do Portal Único, e o " +
      "serviço precisa ser ajustado. As notificações recusadas ficam guardadas no Portal " +
      "Único por 30 dias e podem ser reprocessadas depois da correção.",
  );
}

/** Comando de reenvio de uma DUIMP, para colar no PowerShell da VM. */
function comandoDeReenvio(numeroDuimp: string, identificacaoCarga: string | null): string {
  const corpo = JSON.stringify({
    tipoDocumentoSaida: "DUIMP",
    numeroDocumentoSaida: numeroDuimp,
    ...(identificacaoCarga ? { identificacaoCarga } : {}),
  });
  return (
    'Invoke-RestMethod -Method POST -Uri "http://localhost:3000/webhooks/portal-unico" ' +
    '-ContentType "application/json" -Headers @{ "Secret" = $cfg.PUCOMEX_WEBHOOK_SECRET; ' +
    `"event-type" = "ccti-vinc-docto-saida" } -Body '${corpo}'`
  );
}

const LER_CONFIGURACAO =
  "$cfg = @{}; Get-Content C:\\apps\\cct-armazenagem\\.env | ForEach-Object { " +
  "if ($_ -match '^\\s*([A-Z_]+)=(.*)$') { $cfg[$Matches[1]] = $Matches[2].Trim() } }";

/**
 * A assinatura deste serviço não está entre as ativas no Portal Único.
 * Enquanto for assim, o Portal Único não manda nada e nenhuma DUIMP é
 * processada. Foi o que aconteceu em 30/11/2026, quando a assinatura foi
 * excluída para dar lugar à do sistema de notas fiscais (o Portal Único só
 * aceita uma assinatura por evento) e ninguém ficou sabendo até sentirem
 * falta dos e-mails.
 */
export function alertarAssinaturaAusente(evento: string, endpoint: string, ocupadaPor: string | null): void {
  const situacao = ocupadaPor
    ? `O evento hoje está assinado para outro endereço: ${ocupadaPor}\n` +
      "O Portal Único só aceita uma assinatura por evento para cada login, então a " +
      "assinatura deste serviço foi substituída. Antes de excluir a assinatura desse " +
      "endereço, confirme com o responsável que ele não precisa do evento. Em 30/11/2026 " +
      "foi a sincronização do DuimpWeb, que confirmou não usar este evento."
    : "Não há nenhuma assinatura ativa para esse evento.";

  avisar(
    destinatariosTecnicos(),
    `assinatura:${evento}`,
    SEIS_HORAS_MS,
    `Assinatura do Portal Único NÃO encontrada (${evento})`,
    "A assinatura que faz o Portal Único avisar este serviço não está ativa. Enquanto " +
      "for assim, nenhuma notificação chega, nenhuma DUIMP é processada e nenhum e-mail " +
      "é enviado aos terminais.\n\n" +
      `Quando: ${dataHoraBrasilia()}\n` +
      `Evento: ${evento}\n` +
      `Endereço esperado: ${endpoint}\n\n` +
      `${situacao}\n\n` +
      "Para resolver, recrie a assinatura no Portal Único (Notificações > Assinatura de " +
      "eventos por webhook) com esse endereço e a chave secreta do .env. As DUIMPs " +
      "registradas enquanto a assinatura esteve fora precisam ser reenviadas.",
  );
}

/**
 * O Portal Único registrou falhas ao entregar notificações a este serviço.
 * Cobre o que nunca chega até aqui — por exemplo o bloqueio pelo firewall do
 * Serpro (HTTP 403 do McAfee Web Gateway) visto em 30/11/2026 —, e que
 * portanto nenhum outro alerta pega.
 */
export function alertarFalhasDeEntrega(
  evento: string,
  totalHoje: number,
  novas: number,
  motivo: string,
  duimps: { numero: string; carga: string | null }[],
): void {
  const lista = duimps.slice(0, 15);
  const comandos =
    lista.length > 0
      ? "\n\nDUIMPs nas notificações que falharam hoje (as de outros despachantes ou " +
        "aeroportos o serviço descarta sozinho). Para reenviar, rode na VM, no " +
        `PowerShell:\n\n${LER_CONFIGURACAO}\n\n` +
        lista.map((d) => comandoDeReenvio(d.numero, d.carga)).join("\n\n") +
        (duimps.length > lista.length ? `\n\n(e mais ${duimps.length - lista.length})` : "")
      : "";

  avisar(
    destinatariosTecnicos(),
    `entrega:${evento}`,
    UMA_HORA_MS,
    `Portal Único não está conseguindo entregar as notificações (${evento})`,
    "O Portal Único registrou falhas ao entregar notificações a este serviço. Essas " +
      "notificações não chegaram aqui, então as DUIMPs delas não foram processadas.\n\n" +
      `Quando: ${dataHoraBrasilia()}\n` +
      `Falhas registradas hoje: ${totalHoje} (${novas} desde a última conferência)\n` +
      `Motivo informado pelo Portal Único: ${motivo}\n\n` +
      "Um HTTP 403 com \"McAfee Web Gateway\" é o firewall do Serpro bloqueando a saída " +
      "para o nosso endereço; nesse caso é preciso pedir a liberação ao Serpro." +
      comandos,
  );
}

/** O próprio monitor não conseguiu conferir a assinatura. */
export function alertarMonitorComFalha(err: unknown): void {
  avisar(
    destinatariosTecnicos(),
    "monitor",
    SEIS_HORAS_MS,
    "Não foi possível conferir a assinatura do Portal Único",
    "O monitor que confere a assinatura e as entregas do Portal Único não conseguiu " +
      "fazer a consulta. Enquanto isso, problemas de assinatura ou de entrega não " +
      "geram alerta.\n\n" +
      `Quando: ${dataHoraBrasilia()}\n` +
      `Motivo: ${descreverErro(err)}`,
  );
}
