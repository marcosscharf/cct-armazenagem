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

function avisar(chave: string, intervaloMs: number, assunto: string, texto: string): void {
  if (config.mail.alerta.length === 0) {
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
    para: config.mail.alerta,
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
