import fs from "node:fs";
import path from "node:path";
import { config } from "./config";
import { dataHoraBrasilia } from "./carimboDeHora";
import { descreverErro } from "./portalUnico/erros";
import { listarAssinaturasWebhook, listarFalhasWebhook, FalhaWebhook } from "./portalUnico/client";
import { alertarAssinaturaAusente, alertarFalhasDeEntrega, alertarMonitorComFalha } from "./alertas";

/**
 * Confere periodicamente, no próprio Portal Único, se a assinatura deste
 * serviço continua ativa e se as entregas estão chegando.
 *
 * Por que existe: os dois problemas de novembro/2026 que mais custaram
 * foram invisíveis daqui. A assinatura foi excluída (para dar lugar à do
 * sistema de notas fiscais, já que o Portal Único só aceita uma por evento),
 * e entregas foram bloqueadas pelo firewall do Serpro (HTTP 403). Em nenhum
 * dos dois casos a notificação chega ao serviço, então nenhum outro alerta
 * dispara — só se descobria quando alguém sentia falta de um e-mail.
 */

/**
 * Falhas já avisadas hoje, por evento — para avisar só das novas. Fica em
 * arquivo porque, guardado só na memória, cada reinício do serviço (um
 * deploy, por exemplo) fazia as falhas do dia serem avisadas de novo.
 */
type FalhasVistas = Record<string, { dia: string; quantidade: number }>;
const ARQUIVO_FALHAS_VISTAS = path.resolve(process.env.ARQUIVO_MONITOR_FALHAS ?? "dados/monitor-falhas.json");

function lerFalhasVistas(): FalhasVistas {
  try {
    return JSON.parse(fs.readFileSync(ARQUIVO_FALHAS_VISTAS, "utf8")) as FalhasVistas;
  } catch {
    return {};
  }
}

function gravarFalhasVistas(vistas: FalhasVistas): void {
  try {
    fs.mkdirSync(path.dirname(ARQUIVO_FALHAS_VISTAS), { recursive: true });
    fs.writeFileSync(ARQUIVO_FALHAS_VISTAS, JSON.stringify(vistas), "utf8");
  } catch (err) {
    console.error(`Monitor: não foi possível gravar ${ARQUIVO_FALHAS_VISTAS}: ${descreverErro(err)}`);
  }
}

function mesmoEndereco(a: string, b: string): boolean {
  const normalizar = (url: string) => url.trim().toLowerCase().replace(/\/+$/, "");
  return normalizar(a) === normalizar(b);
}

/** Data de hoje em Brasília no formato que a consulta de falhas pede (ddMMyyyy). */
function hojeDdMMyyyy(): string {
  const [ano, mes, dia] = dataHoraBrasilia().slice(0, 10).split("-");
  return `${dia}${mes}${ano}`;
}

/**
 * O Portal Único devolve no motivo a página de erro inteira (no caso do
 * firewall do Serpro, o HTML do McAfee Web Gateway). Resume em uma linha.
 */
function resumirMotivo(descricao: string | undefined): string {
  if (!descricao) {
    return "não informado";
  }
  const status = /HTTP (\d{3})/.exec(descricao)?.[1];
  const titulo = /<title>([^<]*)<\/title>/i.exec(descricao)?.[1]?.trim();
  if (status) {
    return `HTTP ${status}${titulo ? ` (${titulo})` : ""}`;
  }
  return descricao.length > 200 ? `${descricao.slice(0, 200)}...` : descricao;
}

/** Número da DUIMP e carga de uma notificação de vinculação que falhou. */
function duimpDaFalha(falha: FalhaWebhook): { numero: string; carga: string | null } | null {
  let conteudo = falha.conteudo;
  if (typeof conteudo === "string") {
    try {
      conteudo = JSON.parse(conteudo);
    } catch {
      return null;
    }
  }
  const evento = conteudo as { tipoDocumentoSaida?: string; numeroDocumentoSaida?: string; identificacaoCarga?: string };
  if (evento?.tipoDocumentoSaida !== "DUIMP" || !evento.numeroDocumentoSaida) {
    return null;
  }
  return {
    numero: evento.numeroDocumentoSaida.replace(/[^0-9A-Za-z]/g, ""),
    carga: evento.identificacaoCarga?.trim() || null,
  };
}

export async function conferirAssinatura(): Promise<void> {
  const endpoint = config.pucomex.webhookUrl;
  const eventos = config.pucomex.watchedEventIds.length
    ? config.pucomex.watchedEventIds
    : ["ccti-vinc-docto-saida"];
  const assinaturas = await listarAssinaturasWebhook();

  for (const evento of eventos) {
    const doEvento = assinaturas.filter((a) => a.evento === evento && !a.dataExclusao);
    const nossa = doEvento.find((a) => mesmoEndereco(a.endpoint, endpoint));

    if (!nossa) {
      const ocupadaPor = doEvento[0]?.endpoint ?? null;
      console.error(
        `Monitor: assinatura de ${evento} para ${endpoint} NÃO encontrada` +
          `${ocupadaPor ? `; o evento hoje vai para ${ocupadaPor}` : ""}.`,
      );
      alertarAssinaturaAusente(evento, endpoint, ocupadaPor);
      continue;
    }

    const hoje = hojeDdMMyyyy();
    const falhas = (await listarFalhasWebhook(hoje)).filter((f) => f.evento === evento);
    const todasVistas = lerFalhasVistas();
    const vistas = todasVistas[evento];
    const jaVistas = vistas?.dia === hoje ? vistas.quantidade : 0;
    todasVistas[evento] = { dia: hoje, quantidade: falhas.length };
    gravarFalhasVistas(todasVistas);

    console.log(
      `Monitor: assinatura de ${evento} ativa; último sucesso ${nossa.dataUltimoSucesso ?? "nenhum"}; ` +
        `falhas de entrega hoje: ${falhas.length}.`,
    );

    if (falhas.length > jaVistas) {
      const duimps = falhas
        .map(duimpDaFalha)
        .filter((d): d is { numero: string; carga: string | null } => d !== null)
        .filter((d, i, todas) => todas.findIndex((x) => x.numero === d.numero) === i);
      const motivo = resumirMotivo(falhas[falhas.length - 1]?.descricao);
      console.error(`Monitor: ${falhas.length - jaVistas} nova(s) falha(s) de entrega de ${evento}: ${motivo}.`);
      alertarFalhasDeEntrega(evento, falhas.length, falhas.length - jaVistas, motivo, duimps);
    }
  }
}

/** Primeira conferência um minuto após subir, depois a cada intervalo. */
export function iniciarMonitorAssinatura(): void {
  if (!config.pucomex.webhookUrl) {
    console.log("Monitor de assinatura desligado (PUCOMEX_WEBHOOK_URL vazio).");
    return;
  }

  const conferir = () => {
    conferirAssinatura().catch((err) => {
      console.error(`Monitor: não foi possível conferir a assinatura: ${descreverErro(err)}`);
      alertarMonitorComFalha(err);
    });
  };

  const intervaloMs = Math.max(5, config.pucomex.monitorIntervaloMinutos) * 60 * 1000;
  setTimeout(conferir, 60 * 1000);
  setInterval(conferir, intervaloMs);
  console.log(
    `Monitor de assinatura ligado: confere ${config.pucomex.webhookUrl} a cada ` +
      `${intervaloMs / 60000} min.`,
  );
}
