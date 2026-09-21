/**
 * Cliente para Jev (TypeSafe AI) -- el modelo "System One" usado en el
 * bucle de aprendizaje del bot en lugar de un LLM tradicional (Claude).
 *
 * Diferencia clave con un LLM: Jev NUNCA genera texto libre. Lee una
 * descripcion en lenguaje natural ("state") y responde a un conjunto de
 * preguntas TIPADAS (`questions`), cada una de un tipo cerrado:
 *   - "noul":   pregunta si/no -> devuelve la PROBABILIDAD de que sea cierta.
 *   - "choice": elige UNA opcion de un conjunto fijo (`criteria`).
 *   - "score":  puntua contra niveles/criterios predefinidos.
 * Esto encaja bien con el principio de este bot: el aprendizaje solo puede
 * mover perillas predefinidas (percentil ATR, R:R minimo, killzones
 * bloqueadas), nunca "inventar" logica nueva ni texto libre.
 *
 * NOTA DE IMPLEMENTACION IMPORTANTE:
 * Este cliente se escribio sin poder acceder a la documentacion oficial
 * completa de typesafe.ai / jevapi.org (el entorno donde se genero este
 * codigo tiene bloqueado el acceso de red a esos dominios). El formato de
 * la peticion (`model` + `state` + `questions` a
 * `POST https://api.typesafe.ai/v1/systemone`) esta confirmado por varias
 * fuentes de terceros (curl de ejemplo indexado por buscadores), pero el
 * nombre EXACTO de los campos de la respuesta (si las respuestas vienen
 * bajo `answers`, si la probabilidad se llama `probability` o `confidence`,
 * etc.) es una reconstruccion razonable, no una copia verificada del
 * schema real. `normalizeAnswers()` es el UNICO lugar que hay que revisar
 * y ajustar si tu API key real devuelve nombres de campo distintos --
 * imprime la respuesta cruda en el error para que sea facil de corregir.
 */

export type JevQuestion =
  | { type: "noul"; instructions: string }
  | { type: "choice"; instructions: string; criteria: Record<string, null> }
  | { type: "score"; instructions: string; criteria: Record<string, null> };

export interface JevAnswer {
  /** Para "choice"/"score": la opcion elegida por el modelo. */
  option?: string;
  /** Para "noul": probabilidad (0-1) de que el enunciado sea cierto.
   *  Para "choice"/"score": probabilidad/confianza de la opcion elegida. */
  probability?: number;
  /** Distribucion completa de probabilidad por opcion, si la API la incluye. */
  distribution?: Record<string, number>;
}

export class JevClient {
  constructor(
    private readonly apiKey: string,
    private readonly model: string = "jev-latest",
    private readonly baseUrl: string = "https://api.typesafe.ai/v1/systemone"
  ) {}

  async ask(state: string, questions: Record<string, JevQuestion>): Promise<Record<string, JevAnswer>> {
    const res = await fetch(this.baseUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: this.model, state, questions }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Jev respondio ${res.status} ${res.statusText}: ${body}`);
    }

    const payload = await res.json();
    return this.normalizeAnswers(payload, questions);
  }

  private normalizeAnswers(payload: any, questions: Record<string, JevQuestion>): Record<string, JevAnswer> {
    // Probamos las envolturas mas plausibles para el contenedor de respuestas.
    const container = payload?.answers ?? payload?.results ?? payload;
    const out: Record<string, JevAnswer> = {};

    for (const name of Object.keys(questions)) {
      const raw = container?.[name];
      if (raw == null) {
        throw new Error(
          `La respuesta de Jev no incluyo la pregunta "${name}". ` +
            `Si tu API key funciona pero este error persiste, revisa ` +
            `JevClient.normalizeAnswers() -- el nombre del contenedor de ` +
            `respuestas puede ser distinto al esperado. Respuesta cruda: ` +
            `${JSON.stringify(payload)}`
        );
      }
      out[name] = {
        option: raw.option ?? raw.choice ?? raw.answer ?? raw.decision ?? undefined,
        probability: raw.probability ?? raw.confidence ?? raw.p ?? undefined,
        distribution: raw.distribution ?? raw.probabilities ?? undefined,
      };
    }
    return out;
  }
}
