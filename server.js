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
  if (!value) throw new Error(\`Missing required environment variable: \${name}\`);
}

async function askHermes(question) {
  const baseUrl = HERMES_BASE_URL.replace(/\/+$/, "");
  const endpoint = baseUrl.endsWith("/chat/completions")
    ? baseUrl
    : \`\${baseUrl}/chat/completions\`;

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: \`Bearer \${HERMES_API_KEY}\`,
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

  if (!response.ok) {
    const details = (await response.text()).slice(0, 1000);
    throw new Error(\`Hermes API error \${response.status}: \${details}\`);
  }

  const data = await response.json();
  const answer = data.choices?.[0]?.message?.content;
  if (typeof answer !== "string" || !answer.trim()) {
    throw new Error("Hermes returned an empty or unsupported response");
  }
  return answer.trim().slice(0, 7000);
}

function speak(text, shouldEndSession = true) {
  return {
    version: "1.0",
    response: {
      outputSpeech: { type: "PlainText", text },
      shouldEndSession
    }
  };
}

const LaunchHandler = {
  canHandle(input) {
    return Alexa.getRequestType(input.requestEnvelope) === "LaunchRequest";
  },
  handle() {
    return speak("Hallo! Ich bin dein Family Agent. Was möchtest du wissen?", false);
  }
};

const AskHermesHandler = {
  canHandle(input) {
    return Alexa.getRequestType(input.requestEnvelope) === "IntentRequest" &&
      Alexa.getIntentName(input.requestEnvelope) === "AskHermesIntent";
  },
  async handle(input) {
    const question = Alexa.getSlotValue(input.requestEnvelope, "query");
    if (!question?.trim()) return speak("Was möchtest du wissen?", false);

    try {
      return speak(await askHermes(question.trim()));
    } catch (error) {
      console.error("Hermes request failed:", error.message);
      return speak(
        "Entschuldigung, ich kann den Family Agent gerade nicht erreichen."
      );
    }
  }
};

const HelpHandler = {
  canHandle(input) {
    return Alexa.getRequestType(input.requestEnvelope) === "IntentRequest" &&
      Alexa.getIntentName(input.requestEnvelope) === "AMAZON.HelpIntent";
  },
  handle() {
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
    return speak("Auf Wiedersehen!");
  }
};

const SessionEndedHandler = {
  canHandle(input) {
    return Alexa.getRequestType(input.requestEnvelope) === "SessionEndedRequest";
  },
  handle() {
    return { version: "1.0", response: { shouldEndSession: true } };
  }
};

const ErrorHandler = {
  canHandle() {
    return true;
  },
  handle(_input, error) {
    console.error("Alexa request failed:", error?.message || error);
    return speak("Entschuldigung, es ist ein Fehler aufgetreten.");
  }
};

const skill = Alexa.SkillBuilders.custom()
  .withSkillId(ALEXA_SKILL_ID)
  .addRequestHandlers(
    LaunchHandler,
    AskHermesHandler,
    HelpHandler,
    StopHandler,
    SessionEndedHandler
  )
  .addErrorHandlers(ErrorHandler)
  .create();

const adapter = new ExpressAdapter(skill, true, true);

app.get("/health", (_req, res) => {
  res.status(200).json({ status: "ok" });
});

// Do not parse the body before the ASK adapter: signature verification needs
// the original request body.
app.post("/", adapter.getRequestHandlers());

app.listen(PORT, "0.0.0.0", () => {
  console.log(\`Alexa Bridge listening on port \${PORT}\`);
});
