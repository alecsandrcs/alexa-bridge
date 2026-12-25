"use strict";
const { createHash } = require("node:crypto");
const express = require("express");
const Alexa = require("ask-sdk-core");
const { ExpressAdapter } = require("ask-sdk-express-adapter");

const app = express();
const PORT = Number(process.env.PORT || 3000);
const { HERMES_BASE_URL, HERMES_API_KEY, HERMES_MODEL, ALEXA_SKILL_ID } = process.env;
for (const [name, value] of Object.entries({
  HERMES_BASE_URL, HERMES_API_KEY, HERMES_MODEL, ALEXA_SKILL_ID
})) {
  if (!value) throw new Error("Missing required environment variable: " + name);
}
const base = HERMES_BASE_URL.replace(/\/+$/, "");
const endpoint = base.endsWith("/chat/completions") ? base : base + "/chat/completions";
const revision = "family-ai-5";
const prompt = "Sag zum Beispiel: Frage, warum ist der Himmel blau?";

function log(event, details = {}) {
  console.log(JSON.stringify({ time: new Date().toISOString(), event, ...details }));
}

// ASK wraps this Response in a ResponseEnvelope. PlainText avoids interpreting AI output as SSML.
function speak(text, end = false) {
  const response = { outputSpeech: { type: "PlainText", text }, shouldEndSession: end };
  if (!end) response.reprompt = { outputSpeech: { type: "PlainText", text: prompt } };
  return response;
}

const dns = require("node:dns").promises;
const net = require("node:net");
function parseEndpoint() {
  let parsed;
  try {
    if (endpoint.includes("$" + "{{")) throw Error();
    parsed = new URL(endpoint);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username ||
        parsed.password || parsed.search || parsed.hash || !parsed.hostname ||
        /[\s{}]/.test(endpoint)) throw Error();
  } catch {
    log("hermes.config.invalid", { field: "HERMES_BASE_URL",
      unresolvedReference: endpoint.includes("$" + "{{") });
    throw new Error("Invalid HERMES_BASE_URL. Expected http://hermes-agent.railway.internal:8642/v1");
  }
  return parsed;
}
const url = parseEndpoint();
const host = url.hostname.replace(/^\[|\]$/g, "");
const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
async function diagnose() {
  log("hermes.target", { expectedHost: host === "hermes-agent.railway.internal",
    expectedPath: url.pathname === "/v1/chat/completions", port, protocol: url.protocol });
  await Promise.all([4,6].map(async family => {
    try {
      const {address} = await dns.lookup(host, {family});
      log("hermes.dns", {family, ok:true});
      await new Promise((resolve,reject) => {
        const socket = net.createConnection({host:address, port, family});
        socket.once("error", reject);
        socket.setTimeout(2500, () => socket.destroy(Object.assign(Error(), {code:"ETIMEDOUT"})));
        socket.once("connect", () => {socket.destroy(); resolve();});
      }).then(() => log("hermes.tcp", {family, port, ok:true}),
        e => log("hermes.tcp", {family, port, ok:false, ...failureInfo(e)}));
    } catch (e) { log("hermes.dns", {family, ok:false, ...failureInfo(e)}); }
  }));
}

// Keep the transcript scoped to one Alexa session. The memory scope is per
// Alexa account, which may be shared by multiple speakers in a household.
function sessionHeaders(envelope) {
  const session = envelope.session;
  const account = session?.user?.userId || envelope.context?.System?.user?.userId;
  const digest = value => createHash("sha256").update(value).digest("hex");
  const headers = {};
  if (session?.sessionId) {
    headers["X-Hermes-Session-Id"] = "alexa-" + digest(session.sessionId);
  }
  if (account) {
    headers["X-Hermes-Session-Key"] = "agent:main:alexa:dm:" + digest(account);
  }
  return headers;
}

function failureInfo(error) {
  const cause = error?.cause;
  const codes = [error, cause, ...(cause?.errors || [])]
    .map(e => e?.code).filter(c => typeof c === "string" && /^[A-Z0-9_]{1,64}$/.test(c));
  return { errorType: error?.name, codes: [...new Set(codes)] };
}

// One non-blocking probe. Never send a chat message or expose the response body.
async function checkHermes() {
  try {
    const models = new URL("../models", url);
    const result = await fetch(models, {
      headers: { Authorization: "Bearer " + HERMES_API_KEY },
      redirect: "error", signal: AbortSignal.timeout(5000)
    });
    log("hermes.probe", { status: result.status, port: url.port || "default" });
    await result.body?.cancel();
  } catch (error) {
    log("hermes.probe.failed", failureInfo(error));
  }
}

async function askHermes(question, requestId, envelope) {
  const start = Date.now();
  const headers = sessionHeaders(envelope);
  log("hermes.request.started", { requestId, questionLength: question.length,
    sessionScoped: Boolean(headers["X-Hermes-Session-Id"]),
    memoryScoped: Boolean(headers["X-Hermes-Session-Key"]) });
  const result = await fetch(url, {
    method: "POST", redirect: "error",
    headers: {
      Authorization: "Bearer " + HERMES_API_KEY,
      ...headers,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: HERMES_MODEL,
      messages: [
        { role: "system", content: "Du bist Family Agent. Antworte immer auf Deutsch. Antworte in höchstens drei kurzen Sätzen ohne Markdown. Die Antwort wird laut vorgelesen. Gib keine Geheimnisse oder privaten Nachrichten preis. Formuliere Antworten so, dass Alexa sie gut vorlesen kann. Erfinde keine Informationen." },
        { role: "user", content: question }
      ],
      temperature: 0.4
    }),
    signal: AbortSignal.timeout(120000)
  });
  log("hermes.response.received", { requestId, status: result.status, durationMs: Date.now() - start });
  if (!result.ok) {
    await result.body?.cancel();
    throw new Error("Hermes HTTP error");
  }
  const data = await result.json();
  const answer = data?.choices?.[0]?.message?.content;
  if (typeof answer !== "string" || !answer.trim()) throw new Error("Empty Hermes response");
  const text = answer.trim().slice(0, 7000).replace(/[\uD800-\uDBFF]$/, "");
  log("hermes.response.success", { requestId, answerLength: text.length, durationMs: Date.now() - start });
  return text;
}

const RequestLoggingInterceptor = {
  process({ requestEnvelope: envelope }) {
    const { request, session } = envelope;
    const query = request.intent?.slots?.query?.value;
    log("alexa.request.parsed", {
      requestId: request.requestId, requestType: request.type,
      locale: request.locale, intentName: request.intent?.name || null,
      slotNames: Object.keys(request.intent?.slots || {}),
      queryPresent: Boolean(query?.trim()), queryLength: query?.length || 0,
      sessionNew: session?.new ?? null, sessionIdPresent: Boolean(session?.sessionId)
    });
  }
};

const ResponseLoggingInterceptor = {
  process(input, response) {
    log("alexa.response.ready", {
      requestId: input.requestEnvelope.request.requestId,
      shouldEndSession: response?.shouldEndSession ?? null,
      hasReprompt: Boolean(response?.reprompt),
      outputSpeechType: response?.outputSpeech?.type || null,
      outputSpeechLength: response?.outputSpeech?.text?.length ?? null,
      nestedResponse: Boolean(response?.response)
    });
  }
};

const LaunchHandler = {
  canHandle: input => input.requestEnvelope.request.type === "LaunchRequest",
  handle() {
    log("alexa.launch");
    return speak("Hallo! Ich bin dein Family Agent. Was möchtest du wissen?");
  }
};

const IntentHandler = {
  canHandle: input => input.requestEnvelope.request.type === "IntentRequest",
  async handle(input) {
    const { intent, requestId } = input.requestEnvelope.request;
    switch (intent.name) {
      case "AMAZON.StopIntent":
      case "AMAZON.CancelIntent":
      case "AMAZON.NavigateHomeIntent":
        log("alexa.stop", { requestId });
        return speak("Auf Wiedersehen!", true);
      case "AMAZON.HelpIntent":
        return speak("Du kannst mir eine Frage stellen. " + prompt);
      case "HelloWorldIntent":
        return speak("Hallo! Was möchtest du wissen?");
      case "AskHermesIntent": {
        const question = intent.slots?.query?.value?.trim();
        if (!question) {
          log("alexa.ask_hermes.missing_slot", { requestId });
          return speak("Was möchtest du wissen? " + prompt);
        }
        log("alexa.ask_hermes", { requestId, questionLength: question.length });
        try {
          const answer = await askHermes(question, requestId, input.requestEnvelope);
          log("alexa.ask_hermes.success", { requestId });
          return speak(answer);
        } catch (error) {
          log("alexa.ask_hermes.failed", { requestId, ...failureInfo(error) });
          return speak("Der Family Agent antwortet gerade nicht. Bitte versuche es noch einmal.");
        }
      }
      case "AMAZON.FallbackIntent":
      default:
        log("alexa.fallback", { requestId, intentName: intent.name });
        return speak("Das habe ich nicht verstanden. " + prompt);
    }
  }
};

const SessionEndedHandler = {
  canHandle: input => input.requestEnvelope.request.type === "SessionEndedRequest",
  handle(input) {
    const { requestId, reason, error } = input.requestEnvelope.request;
    log("alexa.session_ended", { requestId, reason, errorType: error?.type });
    return {};
  }
};

const skill = Alexa.SkillBuilders.custom()
  .withSkillId(ALEXA_SKILL_ID)
  .addRequestInterceptors(RequestLoggingInterceptor)
  .addResponseInterceptors(ResponseLoggingInterceptor)
  .addRequestHandlers(LaunchHandler, IntentHandler, SessionEndedHandler)
  .addErrorHandlers({
    canHandle: () => true,
    handle(input, error) {
      log("alexa.handler_error", { requestId: input.requestEnvelope.request.requestId, errorType: error.name });
      if (input.requestEnvelope.request.type === "SessionEndedRequest") return {};
      return speak("Entschuldigung, es ist ein Fehler aufgetreten.", true);
    }
  }).create();

const adapter = new ExpressAdapter(skill, true, true);
app.get("/health", (_req, res) => res.status(200).json({ status: "ok", revision }));

// Preserve the raw body for signature and timestamp verification.
app.post("/", (req, res, next) => {
  const start = Date.now();
  log("http.alexa_post_received", { method: req.method, path: req.path, contentType: req.headers["content-type"] });
  res.on("finish", () => log("http.alexa_post_finished", {
    statusCode: res.statusCode, durationMs: Date.now() - start, contentType: res.getHeader("content-type")
  }));
  res.on("close", () => {
    if (!res.writableFinished) log("http.alexa_post_closed_early", { durationMs: Date.now() - start });
  });
  next();
}, adapter.getRequestHandlers());

if (require.main === module) {
  app.listen(PORT, "0.0.0.0", () => {
    log("server.started", { port: PORT, revision });
    void diagnose();
    void checkHermes();
  });
}
module.exports = { app, skill };
