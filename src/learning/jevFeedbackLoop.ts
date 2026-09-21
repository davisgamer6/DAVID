import { SignalsRepository, StrategyAdjustmentsRepository } from "../db/signalsRepository.js";
import { SignalRecord } from "../types/signal.js";
import { JevClient, JevQuestion, JevAnswer } from "./jevClient.js";
import { loadRuntimeFilters, saveRuntimeFilters, RuntimeFilters } from "./runtimeFilters.js";

const DAY_NAMES = ["Domingo", "Lunes", "Martes", "Miercoles", "Jueves", "Viernes", "Sabado"];

/** Opciones tipadas que Jev puede elegir para el filtro de volatilidad (ATR). */
const ATR_CHOICES: Record<string, number> = {
  mantener: 0,
  subir_5_puntos: 5,
  subir_10_puntos: 10,
  bajar_5_puntos: -5,
};

/** Opciones tipadas que Jev puede elegir para el R:R minimo. */
const RR_CHOICES: Record<string, number> = {
  mantener: 0,
  subir_0_25: 0.25,
  subir_0_5: 0.5,
  bajar_0_25: -0.25,
};

const CONFIDENCE_MAP: Record<string, "low" | "medium" | "high"> = {
  baja: "low",
  media: "medium",
  alta: "high",
};

/** Probabilidad minima para que Jev bloquee una killzone. */
const KILLZONE_BLOCK_THRESHOLD = 0.65;
const SIN_KILLZONE = "SIN_KILLZONE";

export interface FeedbackLoopConfig {
  windowHours: number;
  minSamples: number;
  autoApply: boolean;
  runtimeFiltersPath: string;
}

interface SignalSummary {
  id: string;
  strategyId: string;
  symbol: string;
  direction: string;
  status: string;
  riskReward: number;
  createdAt: string;
  killzone: string | null;
  dayOfWeekUTC: string;
  hourUTC: number;
  matchedConditions: string[];
  mae: number | null;
  mfe: number | null;
}

interface CritiqueInputData {
  windowStart: string;
  windowEnd: string;
  totalResolved: number;
  wins: number;
  losses: number;
  winRate: number | null;
  breakdownByKillzone: Record<string, { total: number; wins: number; losses: number; winRate: number }>;
  breakdownByDayOfWeek: Record<string, { total: number; wins: number; losses: number; winRate: number }>;
  breakdownByStrategy: Record<string, { total: number; wins: number; losses: number; winRate: number }>;
  losingSignals: SignalSummary[];
  winningSignals: SignalSummary[];
}

function toSummary(signal: SignalRecord): SignalSummary {
  const context = safeParseContext(signal.contextJson);
  const created = new Date(signal.createdAt);
  return {
    id: signal.id,
    strategyId: signal.strategyId,
    symbol: signal.symbol,
    direction: signal.direction,
    status: signal.status,
    riskReward: signal.riskReward,
    createdAt: signal.createdAt,
    killzone: context.killzone ?? null,
    dayOfWeekUTC: DAY_NAMES[created.getUTCDay()],
    hourUTC: created.getUTCHours(),
    matchedConditions: context.matchedConditions ?? [],
    mae: signal.mae,
    mfe: signal.mfe,
  };
}

function safeParseContext(json: string): { killzone?: string | null; matchedConditions?: string[] } {
  try {
    return JSON.parse(json);
  } catch {
    return {};
  }
}

function breakdown(signals: SignalRecord[], keyFn: (s: SignalRecord) => string) {
  const groups = new Map<string, { total: number; wins: number; losses: number }>();
  for (const s of signals) {
    const key = keyFn(s);
    const g = groups.get(key) ?? { total: 0, wins: 0, losses: 0 };
    g.total += 1;
    if (s.status === "WIN") g.wins += 1;
    if (s.status === "LOSS") g.losses += 1;
    groups.set(key, g);
  }
  const result: Record<string, { total: number; wins: number; losses: number; winRate: number }> = {};
  for (const [key, g] of groups) {
    const decided = g.wins + g.losses;
    result[key] = { ...g, winRate: decided > 0 ? g.wins / decided : 0 };
  }
  return result;
}

function pct(n: number | null): string {
  return n != null ? `${(n * 100).toFixed(1)}%` : "N/A";
}

function killzoneQuestionKey(killzone: string): string {
  return `bloquear_killzone__${killzone}`;
}

function buildStateText(input: CritiqueInputData): string {
  return `Ventana de analisis: ${input.windowStart} a ${input.windowEnd}.
Resumen: ${input.totalResolved} señales resueltas (${input.wins} ganadoras, ${input.losses} perdedoras). Win rate global: ${pct(input.winRate)}.

Desglose por killzone (total/wins/losses/winRate):
${JSON.stringify(input.breakdownByKillzone, null, 2)}

Desglose por dia de la semana UTC:
${JSON.stringify(input.breakdownByDayOfWeek, null, 2)}

Desglose por estrategia:
${JSON.stringify(input.breakdownByStrategy, null, 2)}

Señales perdedoras (detalle -- buscar patrones comunes de horario/killzone/condicion):
${JSON.stringify(input.losingSignals, null, 2)}

Señales ganadoras (detalle, para contraste):
${JSON.stringify(input.winningSignals, null, 2)}`;
}

function buildQuestions(input: CritiqueInputData, current: RuntimeFilters): { questions: Record<string, JevQuestion>; killzoneNames: string[] } {
  const killzoneNames = Object.keys(input.breakdownByKillzone).filter((k) => k !== SIN_KILLZONE);

  const questions: Record<string, JevQuestion> = {
    ajusteATR: {
      type: "choice",
      instructions:
        `Filtro actual de percentil minimo de ATR (volatilidad): ${current.minATRPercentile ?? "sin filtro"}. ` +
        `Con base en el estado (desglose de señales ganadoras vs perdedoras), decide si este filtro deberia ` +
        `subir (para exigir mas volatilidad y filtrar entradas debiles) o bajar.`,
      criteria: Object.fromEntries(Object.keys(ATR_CHOICES).map((k) => [k, null])),
    },
    ajusteRR: {
      type: "choice",
      instructions:
        `Ratio riesgo:beneficio (R:R) minimo actual: ${current.minRiskReward ?? 2}. Decide si este minimo deberia ` +
        `subir o bajar con base en el estado.`,
      criteria: Object.fromEntries(Object.keys(RR_CHOICES).map((k) => [k, null])),
    },
    confianzaMuestra: {
      type: "score",
      instructions:
        `Evalua que tan confiable es estadisticamente esta muestra (tamaño=${input.totalResolved}, ` +
        `winRate=${pct(input.winRate)}) para tomar decisiones de ajuste de filtros. Si la muestra es pequeña o ` +
        `los patrones no son claros, la confianza debe ser baja.`,
      criteria: { baja: null, media: null, alta: null },
    },
  };

  for (const kz of killzoneNames) {
    questions[killzoneQuestionKey(kz)] = {
      type: "noul",
      instructions:
        `Segun el desglose por killzone del estado, ¿el rendimiento de la killzone "${kz}" es lo bastante malo ` +
        `como para bloquearla temporalmente?`,
    };
  }

  return { questions, killzoneNames };
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

interface RecommendedFilters {
  minATRPercentile: number | null;
  minRiskReward: number | null;
  blockedKillzones: string[];
}

function interpretAnswers(
  answers: Record<string, JevAnswer>,
  current: RuntimeFilters,
  killzoneNames: string[]
): { recommendedFilters: RecommendedFilters; confidence: "low" | "medium" | "high" } {
  const confidenceOption = answers.confianzaMuestra?.option ?? "media";
  const confidence = CONFIDENCE_MAP[confidenceOption] ?? "medium";

  // Salvaguarda: si Jev evalua la muestra como poco confiable, no se
  // aplican cambios agresivos -- se registra el analisis igual, pero sin
  // mover los filtros (equivalente a la regla que antes seguia Claude).
  const applyChanges = confidence !== "low";

  const atrChoice = answers.ajusteATR?.option ?? "mantener";
  const atrDelta = applyChanges ? ATR_CHOICES[atrChoice] ?? 0 : 0;
  const minATRPercentile =
    current.minATRPercentile != null
      ? atrDelta !== 0
        ? clamp(current.minATRPercentile + atrDelta, 0, 100)
        : current.minATRPercentile
      : atrDelta > 0
        ? clamp(50 + atrDelta, 0, 100)
        : null;

  const rrChoice = answers.ajusteRR?.option ?? "mantener";
  const rrDelta = applyChanges ? RR_CHOICES[rrChoice] ?? 0 : 0;
  const minRiskReward =
    current.minRiskReward != null
      ? rrDelta !== 0
        ? Math.max(1, current.minRiskReward + rrDelta)
        : current.minRiskReward
      : rrDelta > 0
        ? 2 + rrDelta
        : null;

  const blockedKillzones: string[] = [];
  if (applyChanges) {
    for (const kz of killzoneNames) {
      const prob = answers[killzoneQuestionKey(kz)]?.probability ?? 0;
      if (prob >= KILLZONE_BLOCK_THRESHOLD) blockedKillzones.push(kz);
    }
  }

  return { recommendedFilters: { minATRPercentile, minRiskReward, blockedKillzones }, confidence };
}

/** Genera un resumen legible de forma 100% deterministica a partir de datos
 *  estructurados (no es texto generado por IA) -- reemplaza los "hallazgos"
 *  en prosa que antes escribia Claude, ya que Jev nunca devuelve texto libre. */
function buildDeterministicSummary(
  input: CritiqueInputData,
  answers: Record<string, JevAnswer>,
  recommendedFilters: RecommendedFilters,
  confidence: string
): string {
  const fmtProb = (p?: number) => (p != null ? `${(p * 100).toFixed(0)}%` : "?");
  const lines: string[] = [
    `Analisis Jev sobre ${input.totalResolved} señales (${input.wins}W/${input.losses}L, winRate=${pct(input.winRate)}). Confianza de la muestra: ${confidence}.`,
    `Filtro ATR: opcion "${answers.ajusteATR?.option ?? "mantener"}" (prob=${fmtProb(answers.ajusteATR?.probability)}) -> minATRPercentile=${recommendedFilters.minATRPercentile ?? "sin cambio"}.`,
    `Filtro R:R: opcion "${answers.ajusteRR?.option ?? "mantener"}" (prob=${fmtProb(answers.ajusteRR?.probability)}) -> minRiskReward=${recommendedFilters.minRiskReward ?? "sin cambio"}.`,
  ];
  if (recommendedFilters.blockedKillzones.length > 0) {
    lines.push(`Killzones bloqueadas (prob >= ${KILLZONE_BLOCK_THRESHOLD}): ${recommendedFilters.blockedKillzones.join(", ")}.`);
  } else {
    lines.push(`Ninguna killzone supero el umbral de bloqueo (${KILLZONE_BLOCK_THRESHOLD}).`);
  }
  if (confidence === "low") {
    lines.push(`Confianza baja: no se aplicaron cambios de filtro, solo se registra el analisis.`);
  }
  return lines.join("\n");
}

/**
 * BUCLE DE APRENDIZAJE Y AUTO-MEJORA (FEEDBACK LOOP CON JEV)
 * ============================================================================
 * 1. Lee las señales resueltas (WIN/LOSS) en la ventana configurada.
 * 2. Calcula desgloses (killzone, dia de semana, estrategia) en el propio
 *    bot -- Jev nunca hace aritmetica ni analiza texto libre, solo responde
 *    preguntas tipadas con datos ya agregados como contexto.
 * 3. Le pide a Jev decisiones tipadas (ajuste de ATR, ajuste de R:R,
 *    bloqueo por killzone, confianza de la muestra) en vez de un JSON
 *    generado libremente.
 * 4. Registra la recomendacion en `strategy_adjustments` (auditoria; el
 *    resumen se genera de forma deterministica a partir de las respuestas
 *    de Jev, no es texto de IA).
 * 5. Si FEEDBACK_LOOP_AUTO_APPLY=true, fusiona la recomendacion dentro del
 *    archivo de filtros de runtime; si no, queda pendiente de aprobacion
 *    humana (Human-in-the-loop tambien para el propio aprendizaje).
 */
export async function runFeedbackLoop(
  signalsRepo: SignalsRepository,
  adjustmentsRepo: StrategyAdjustmentsRepository,
  jev: JevClient,
  config: FeedbackLoopConfig
): Promise<{ ran: boolean; reason?: string }> {
  const windowEnd = new Date();
  const windowStart = new Date(windowEnd.getTime() - config.windowHours * 3_600_000);

  const resolved = signalsRepo.getResolvedSince(windowStart.toISOString());
  if (resolved.length < config.minSamples) {
    return { ran: false, reason: `muestra insuficiente (${resolved.length} < ${config.minSamples})` };
  }

  const losing = resolved.filter((s) => s.status === "LOSS");
  const winning = resolved.filter((s) => s.status === "WIN");
  const wins = winning.length;
  const losses = losing.length;
  const decided = wins + losses;

  const input: CritiqueInputData = {
    windowStart: windowStart.toISOString(),
    windowEnd: windowEnd.toISOString(),
    totalResolved: resolved.length,
    wins,
    losses,
    winRate: decided > 0 ? wins / decided : null,
    breakdownByKillzone: breakdown(resolved, (s) => safeParseContext(s.contextJson).killzone ?? SIN_KILLZONE),
    breakdownByDayOfWeek: breakdown(resolved, (s) => DAY_NAMES[new Date(s.createdAt).getUTCDay()]),
    breakdownByStrategy: breakdown(resolved, (s) => s.strategyId),
    losingSignals: losing.map(toSummary),
    winningSignals: winning.map(toSummary),
  };

  const current = await loadRuntimeFilters(config.runtimeFiltersPath);
  const { questions, killzoneNames } = buildQuestions(input, current);
  const state = buildStateText(input);
  const answers = await jev.ask(state, questions);
  const { recommendedFilters, confidence } = interpretAnswers(answers, current, killzoneNames);
  const summary = buildDeterministicSummary(input, answers, recommendedFilters, confidence);

  const adjustmentId = adjustmentsRepo.insert({
    analysisWindowStart: input.windowStart,
    analysisWindowEnd: input.windowEnd,
    sampleSize: input.totalResolved,
    winRate: input.winRate,
    modelSummary: summary,
    modelProvider: "jev",
    recommendedFiltersJson: JSON.stringify(recommendedFilters),
    rawAnswersJson: JSON.stringify(answers),
    applied: false,
  });

  console.log(`\n[FeedbackLoop] Analisis de Jev (muestra=${input.totalResolved}, winRate=${pct(input.winRate)}):`);
  console.log(summary);

  if (config.autoApply) {
    const merged = mergeRuntimeFilters(current, recommendedFilters);
    await saveRuntimeFilters(config.runtimeFiltersPath, merged);
    adjustmentsRepo.markApplied(adjustmentId);
    console.log(`  -> Filtros de runtime actualizados automaticamente en ${config.runtimeFiltersPath}`);
  } else {
    console.log(
      `  -> Recomendacion registrada en strategy_adjustments (id=${adjustmentId}) pendiente de revision humana. ` +
        `Activa FEEDBACK_LOOP_AUTO_APPLY=true para aplicarla automaticamente.`
    );
  }

  return { ran: true };
}

function mergeRuntimeFilters(current: RuntimeFilters, recommended: RecommendedFilters): RuntimeFilters {
  return {
    ...current,
    minATRPercentile: recommended.minATRPercentile ?? current.minATRPercentile,
    minRiskReward: recommended.minRiskReward ?? current.minRiskReward,
    blockedKillzones: recommended.blockedKillzones.length ? recommended.blockedKillzones : current.blockedKillzones,
    notes: `Ultima actualizacion automatica del bucle de aprendizaje (Jev): ${new Date().toISOString()}`,
  };
}
