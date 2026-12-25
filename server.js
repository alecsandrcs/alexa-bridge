const express = require("express");
const Alexa = require("ask-sdk-core");
const { ExpressAdapter } = require("ask-sdk-express-adapter");

const app = express();
const PORT = Number(process.env.PORT || 3000);

const HERMES_BASE_URL = process.env.HERMES_BASE_URL;
const HERMES_API_KEY = process.env.HERMES_API_KEY;
const HERMES_MODEL = process.env.HERMES_MODEL;
const ALEXA_SKILL_ID = process.env.ALEXA_SKILL_ID;

for (const [name, value] of Object.entries({
  HERMES_BASE_URL,
  HERMES_API_KEY,
  HERMES_MODEL,
  ALEXA_SKILL_ID
})) {
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
}

function log(event, details = {}) {
  console.log(JSON.stringify({
    time: new Date().toISOString(),
    event,
    ...details
  }));
}

async function askHermes(question) {
  const baseUrl = HERMES_BASE_URL.replace(/\/+$/, "");
  const endpoint = baseUrl.endsWith("/chat/completions")
    ? baseUrl
    : `${baseUrl}/chat/completions`;

  log("hermes.request.started", { endpoint, model: HERMES_MODEL, questionLength: question.length });

  const startedAt = Date.now();
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${HERMES_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: HERMES_MODEL,
      messages: [
        {
          role: "system",
          content:
            "Du bist Family Agent. Antworte immer auf Deutsch. " +
            "Sprich natürlich, freundlich und knapp. " +
            "Formuliere Antworten so, dass Alexa sie gut vorlesen kann. " +
            "Erfinde keine Informationen."
        },
        { role: "user", content: question }
      ],
      temperature: 0.4
    }),
    signal: AbortSignal.timeout(20000)
  });

  log("hermes.response.received", {
    status: response.status,
    durationMs: Date.now() - startedAt
  });

  if (!response.ok) {
    const details = (await response.text()).slice(0, 1000);
    throw new Error(`Hermes API error ${response.status}: ${details}`);
  }

  const data = await response.json();
  const answer = data.choices?.[0]?.message?.content;
  if (typeof answer !== "string" || !answer.trim()) {
    throw new Error("Hermes returned an empty or unsupported response");
  }
  log("hermes.response.success", { answerLength: answer.trim().length });
  return answer.trim().slice(0, 7000);
}

// Log the parsed Alexa envelope after ASK SDK signature verification.
// Never log the full utterance or session/application secrets.
const RequestLoggingInterceptor = {
  process(handlerInput) {
    const envelope = handlerInput.requestEnvelope || {};
    const request = envelope.request || {};
    const intent = request.intent || {};
    const slots = intent.slots || {};
    const query = slots.query?.value;
    log("alexa.request.parsed", {
      requestType: request.type || null,
      requestId: request.requestId || null,
      locale: request.locale || null,
      intentName: intent.name || null,
      slotNames: Object.keys(slots),
      queryPresent: typeof query === "string" && Boolean(query.trim()),
      queryLength: typeof query === "string" ? query.length : 0,
      sessionNew: envelope.session?.new ?? null,
      sessionIdPresent: Boolean(envelope.session?.sessionId)
    });
  }
};

function speak(text, shouldEndSession = true, repromptText = null) {
  const response = {
    outputSpeech: { type: "PlainText", text },
    shouldEndSession
  };

  if (repromptText) {
    response.reprompt = {
      outputSpeech: { type: "PlainText", text: repromptText }
    };
  }

  return { version: "1.0", response };
}

const ResponseLoggingInterceptor = {
  process(_handlerInput, responseEnvelope) {
    const response = responseEnvelope?.response || responseEnvelope || {};
    const outputSpeech = response.outputSpeech || {};
    const repromptSpeech = response.reprompt?.outputSpeech || {};

    log("alexa.response.ready", {
      shouldEndSession: response.shouldEndSession ?? null,
      hasReprompt: Boolean(response.reprompt),
      repromptSpeechType: repromptSpeech.type || null,
      outputSpeechType: outputSpeech.type || null,
      outputSpeechLength:
        typeof outputSpeech.text === "string" ? outputSpeech.text.length : null
    });
  }
};

const LaunchHandler = {
  canHandle(input) {
    return Alexa.getRequestType(input.requestEnvelope) === "LaunchRequest";
  },
  handle() {
    log("alexa.launch");
    return speak(
      "Hallo! Ich bin dein Family Agent. Was möchtest du wissen?",
      false,
      "Du kannst jetzt deine Frage stellen. Beginne zum Beispiel mit: Frage, wie spät ist es?"
    );
  }
};

const AskHermesHandler = {
  canHandle(input) {
    return Alexa.getRequestType(input.requestEnvelope) === "IntentRequest" &&
      Alexa.getIntentName(input.requestEnvelope) === "AskHermesIntent";
  },
  async handle(input) {
    const question = Alexa.getSlotValue(input.requestEnvelope, "query");
    log("alexa.ask_hermes", {
      intent: "AskHermesIntent",
      slotPresent: Boolean(question?.trim()),
      questionLength: question?.length || 0
    });

    if (!question?.trim()) {
      log("alexa.ask_hermes.missing_slot");
      return speak("Was möchtest du wissen?", false);
    }

    try {
      const answer = await askHermes(question.trim());
      log("alexa.ask_hermes.success");
      return speak(answer);
    } catch (error) {
      log("alexa.ask_hermes.failed", { error: error.message });
      return speak(
        "Entschuldigung, ich kann den Family Agent gerade nicht erreichen."
      );
    }
  }
};

const FallbackHandler = {
  canHandle(input) {
    return Alexa.getRequestType(input.requestEnvelope) === "IntentRequest" &&
      Alexa.getIntentName(input.requestEnvelope) === "AMAZON.FallbackIntent";
  },
  handle(input) {
    const request = input.requestEnvelope.request || {};
    log("alexa.fallback", {
      requestId: request.requestId || null,
      intentName: request.intent?.name || "AMAZON.FallbackIntent",
      locale: request.locale || null
    });
    return speak(
      "Das habe ich nicht verstanden. Bitte formuliere deine Frage anders.",
      false,
      "Du kannst mich zum Beispiel etwas fragen oder sagen: Frage, wie funktioniert künstliche Intelligenz?"
    );
  }
};

const HelpHandler = {
  canHandle(input) {
    return Alexa.getRequestType(input.requestEnvelope) === "IntentRequest" &&
      Alexa.getIntentName(input.requestEnvelope) === "AMAZON.HelpIntent";
  },
  handle() {
    log("alexa.help");
    return speak(
      "Du kannst mich zum Beispiel nach dem Wetter, Familienplänen oder KI-Neuigkeiten fragen.",
      false
    );
  }
};

const StopHandler = {
  canHandle(input) {
    if (Alexa.getRequestType(input.requestEnvelope) !== "IntentRequest") return false;
    const name = Alexa.getIntentName(input.requestEnvelope);
    return name === "AMAZON.StopIntent" || name === "AMAZON.CancelIntent";
  },
  handle() {
    log("alexa.stop");
    return speak("Auf Wiedersehen!");
  }
};

const SessionEndedHandler = {
  canHandle(input) {
    return Alexa.getRequestType(input.requestEnvelope) === "SessionEndedRequest";
  },
  handle(input) {
    const request = input.requestEnvelope.request || {};
    log("alexa.session_ended", {
      requestId: request.requestId || null,
      reason: request.reason || null,
      errorType: request.error?.type || null
    });
    return { version: "1.0", response: { shouldEndSession: true } };
  }
};

const ErrorHandler = {
  canHandle() {
    return true;
  },
  handle(_input, error) {
    log("alexa.handler_error", { error: error?.message || String(error) });
    return speak("Entschuldigung, es ist ein Fehler aufgetreten.");
  }
};

const skill = Alexa.SkillBuilders.custom()
  .withSkillId(ALEXA_SKILL_ID)
  .addRequestInterceptors(RequestLoggingInterceptor)
  .addResponseInterceptors(ResponseLoggingInterceptor)
  .addRequestHandlers(
    LaunchHandler,
    AskHermesHandler,
    FallbackHandler,
    HelpHandler,
    StopHandler,
    SessionEndedHandler
  )
  .addErrorHandlers(ErrorHandler)
  .create();

const adapter = new ExpressAdapter(skill, true, true);

app.get("/health", (_req, res) => {
  log("http.health_check");
  res.status(200).json({ status: "ok" });
});

// Log every Alexa HTTP request without reading or parsing its body.
// The ASK adapter must receive the original body for signature verification.
app.post("/", (req, res, next) => {
  const startedAt = Date.now();
  log("http.alexa_post_received", {
    method: req.method,
    path: req.path,
    contentType: req.headers["content-type"] || null,
    requestIdHeader: req.headers["x-amzn-requestid"] || null
  });
  res.on("finish", () => {
    log("http.alexa_post_finished", {
      statusCode: res.statusCode,
      durationMs: Date.now() - startedAt,
      contentType: res.getHeader("content-type") || null
    });
  });
  res.on("close", () => {
    if (!res.writableFinished) {
      log("http.alexa_post_closed_early", {
        statusCode: res.statusCode,
        durationMs: Date.now() - startedAt
      });
    }
  });
  next();
}, adapter.getRequestHandlers());

app.listen(PORT, "0.0.0.0", () => {
  log("server.started", { port: PORT });
});
