import { SendCalculoArmazenagemEmailInput } from "./types";
import { formatarCnpj, formatarNumeroDuimp } from "../portalUnico/format";

/**
 * Padrão de assunto exigido pelo terminal de cargas do RioGaleão:
 * "DUIMP <número> // <cliente> (<referência Nicomex>) // SOLICITAÇÃO DE CÁLCULO"
 */
export function buildSubject(input: SendCalculoArmazenagemEmailInput): string {
  const numero = formatarNumeroDuimp(input.numeroDuimp);
  const cliente = nomeCurtoDoCliente(input.nomeImportador);
  const referencia = input.referenciaNicomex ? ` (${input.referenciaNicomex})` : " (REF NÃO ENCONTRADA)";
  return `DUIMP ${numero} // ${cliente}${referencia} // SOLICITAÇÃO DE CÁLCULO`;
}

/**
 * Primeiro nome do cliente, para o assunto. Quando o nome começa por
 * iniciais soltas, a primeira palavra sozinha não identifica ninguém
 * ("L M C METALURGICA LTDA" daria "L"): duas ou mais iniciais são juntadas
 * ("LMC"); uma inicial só leva junto a palavra seguinte ("J MACEDO").
 */
export function nomeCurtoDoCliente(nome: string | null | undefined): string {
  const palavras = (nome ?? "").trim().split(/\s+/).filter(Boolean);
  const ehInicial = (palavra: string) => /^[A-Za-zÀ-ÿ]\.?$/.test(palavra);
  let iniciais = 0;
  while (iniciais < palavras.length && ehInicial(palavras[iniciais])) {
    iniciais += 1;
  }
  if (iniciais >= 2) {
    return palavras.slice(0, iniciais).map((p) => p.replace(".", "")).join("");
  }
  if (iniciais === 1 && palavras.length > 1) {
    return `${palavras[0]} ${palavras[1]}`;
  }
  return palavras[0] ?? "";
}

export function buildBody(input: SendCalculoArmazenagemEmailInput): string {
  const linhas = [
    input.rota.saudacao,
    "",
    input.rota.introducao,
    "",
    `AWB: ${input.numeroAwb}`,
    `DUIMP: ${formatarNumeroDuimp(input.numeroDuimp)}`,
  ];

  if (input.cnpjPagador) {
    linhas.push(`CNPJ pagador ${formatarCnpj(input.cnpjPagador)}`);
  }

  linhas.push(
    "",
    "Segue em anexo o extrato da DUIMP e os dados do CCT vinculados.",
    "",
    "Grupo Nicomex",
    "Tel: (21) 3184-6100",
    "E-mail: dad@nicomex.com.br",
    "",
    "Solicitação gerada automaticamente.",
  );

  return linhas.join("\n");
}

/**
 * Versão HTML do corpo — usada no envio de verdade (Graph e SMTP) pra
 * poder destacar a linha "CNPJ pagador" em negrito e amarelo, o que texto
 * puro não permite. `buildBody` continua sendo a versão texto (log de
 * DRY_RUN e fallback multipart no SMTP).
 */
export function buildHtmlBody(input: SendCalculoArmazenagemEmailInput): string {
  const linhaCnpjPagador = input.cnpjPagador
    ? `<p><strong style="background-color:#FFFF00;">CNPJ pagador ${formatarCnpj(input.cnpjPagador)}</strong></p>`
    : "";

  return (
    `<p>${input.rota.saudacao}</p>` +
    `<p>${input.rota.introducao}</p>` +
    `<p>AWB: ${input.numeroAwb}<br>DUIMP: ${formatarNumeroDuimp(input.numeroDuimp)}</p>` +
    linhaCnpjPagador +
    `<p>Segue em anexo o extrato da DUIMP e os dados do CCT vinculados.</p>` +
    `<p>Grupo Nicomex<br>Tel: (21) 3184-6100<br>E-mail: dad@nicomex.com.br</p>` +
    `<p>Solicitação gerada automaticamente.</p>`
  );
}
