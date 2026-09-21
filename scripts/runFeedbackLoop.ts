import { env, required } from "../src/config/env.js";
import { getDb } from "../src/db/database.js";
import { SignalsRepository, StrategyAdjustmentsRepository } from "../src/db/signalsRepository.js";
import { JevClient } from "../src/learning/jevClient.js";
import { runFeedbackLoop } from "../src/learning/jevFeedbackLoop.js";

const apiKey = required("TYPESAFE_API_KEY");

const db = getDb(env.sqliteDbPath);
const signalsRepo = new SignalsRepository(db);
const adjustmentsRepo = new StrategyAdjustmentsRepository(db);
const jev = new JevClient(apiKey, env.jevModel);

const result = await runFeedbackLoop(signalsRepo, adjustmentsRepo, jev, {
  windowHours: env.feedbackLoopIntervalHours,
  minSamples: env.feedbackLoopMinSamples,
  autoApply: env.feedbackLoopAutoApply,
  runtimeFiltersPath: env.runtimeFiltersPath,
});

if (!result.ran) {
  console.log(`Bucle de aprendizaje no ejecutado: ${result.reason}`);
}
