import "./carimboDeHora";
import express, { NextFunction, Request, Response } from "express";
import bodyParser from "body-parser";
import { config } from "./config";
import { webhookRouter } from "./portalUnico/webhookRouter";
import { alertarNotificacaoRecusada } from "./alertas";
import { iniciarMonitorAssinatura } from "./monitorAssinatura";

const app = express();

// body-parser 2.x em vez do `express.json()` do Express 4 (body-parser 1.x):
// a partir de novembro/2026 o Portal Único passou a mandar as notificações
// compactadas com Brotli (`Content-Encoding: br`), que a versão 1.x não sabe
// abrir. Ela recusava a chamada com 415 antes de o nosso código rodar — o
// evento nem aparecia no log, e as solicitações se perdiam sem rastro além
// de um erro genérico no err.log. A 2.x entende br, gzip e deflate.
app.use(bodyParser.json());

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

app.use(webhookRouter);

// Requisição recusada antes de chegar ao nosso código (corpo ilegível,
// compactação desconhecida, JSON inválido): registra em uma linha, com os
// cabeçalhos que explicam o motivo, em vez do stack trace padrão do Express.
// Se o Portal Único mudar o formato de novo, é esta linha que vai mostrar.
app.use((err: Error & { status?: number }, req: Request, res: Response, _next: NextFunction) => {
  const detalhes =
    `event-type: ${req.header("event-type") ?? "nenhum"}, ` +
    `content-type: ${req.header("content-type") ?? "nenhum"}, ` +
    `content-encoding: ${req.header("content-encoding") ?? "nenhum"}`;
  console.error(`Requisição recusada em ${req.method} ${req.path}: ${err.message} (${detalhes})`);

  // Alerta só quando a chamada traz a chave secreta certa, ou seja, é mesmo
  // o Portal Único. O endpoint é público, e lixo mandado por robôs da
  // internet não deve virar e-mail.
  const segredo = config.pucomex.webhookSecret;
  if (segredo && req.header("Secret") === segredo) {
    alertarNotificacaoRecusada(err.message, detalhes);
  }

  res.status(err.status ?? 500).json({ error: err.message });
});

app.listen(config.port, () => {
  console.log(`cct-armazenagem ouvindo na porta ${config.port}`);
  iniciarMonitorAssinatura();
});
