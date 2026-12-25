"use strict";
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
const base = HERMES_BASE_URL.replace(/\\/+$/, "");
const endpoint = base.endsWith("/chat/completions") ? base : base + "/chat/completions";
const revision = "family-ai-2";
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

async function askHermes(question, requestId) {
  const start = Date.now();
  log("hermes.request.started", { requestId, questionLength: question.length });
  const result = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + HERMES_API_KEY,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: HERMES_MODEL,
      messages: [
        { role: "system", content: "Du bist Family Agent. Antworte immer auf Deutsch. Sprich natürlich, freundlich und knapp. Formuliere Antworten so, dass Alexa sie gut vorlesen kann. Erfinde keine Informationen." },
        { role: "user", content: question }
      ],
      temperature: 0.4
    }),
    signal: AbortSignal.timeout(6000)
  });
  log("hermes.response.received", { requestId, status: result.status, durationMs: Date.now() - start });
  if (!result.ok) {
    await result.body?.cancel();
    throw new Error("Hermes HTTP error");
  }
  const data = await result.json();
  const answer = data?.choices?.[0]?.message?.content;
  if (typeof answer !== "string" || !answer.trim()) throw new Error("Empty Hermes response");
  const text = answer.trim().slice(0, 7000).replace(/[\\uD800-\\uDBFF]$/, "");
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
          const answer = await askHermes(question, requestId);
          log("alexa.ask_hermes.success", { requestId });
          return speak(answer);
        } catch (error) {
          log("alexa.ask_hermes.failed", { requestId, errorType: error.name });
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
  app.listen(PORT, "0.0.0.0", () => log("server.started", { port: PORT, revision }));
}
module.exports = { app, skill };
