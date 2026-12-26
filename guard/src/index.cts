// pulsefeed-x402-guard — прослойка безопасности для x402-платежей агента.
// Оборачивает платёжный fetch: ПЕРЕД каждой оплатой проверяет эндпоинт у PulseFeed
// и блокирует мёртвые/скам/рискованные. Ноль зависимостей (global fetch, Node 18+).
//
// Единственная реализация — этот CommonJS-модуль (index.cts → dist/index.cjs). ESM-вход
// dist/index.js лишь реэкспортирует его: так класс PaymentBlockedError один на оба формата,
// и `instanceof` работает, даже если require и import встретились в одном процессе.
//
//   import { guardFetch } from "pulsefeed-x402-guard";
//   import { wrapFetchWithPaymentFromConfig } from "@x402/fetch";   // x402 v2
//   const paying = wrapFetchWithPaymentFromConfig(fetch, { schemes: [...] });
//   const safe = guardFetch(paying);           // блокирует оплату мёртвых/скам-эндпоинтов
//   await safe("https://some-x402-service/api"); // проверено, потом оплачено

import { paymentAdvice, type SpendDecision } from "./paymentAdvice.cjs";

export type Verdict = "safe" | "caution" | "avoid" | "unknown";

export interface TrustVerdict {
  endpoint: string;
  known: boolean;
  live?: boolean;
  score?: number;
  verdict: Verdict;
  recommendation?: SpendDecision;
  registryVerdict?: Verdict | null;
  riskLevel?: string;
  flags?: string[];
  receiverProfile?: string | null;
  receiverStability?: string | null;
  advice?: string;
  note?: string;
}

type FetchLike = (input: any, init?: any) => Promise<any>;

export interface GuardOptions {
  /** Базовый URL PulseFeed. По умолчанию https://pulsefeed.dev */
  apiUrl?: string;
  /** Дополнительные блокировки. Ослабить обязательную проверку этими настройками нельзя. */
  block?: Verdict[];
  /** @deprecated Оставлено для совместимости. Неизвестный маршрут всегда блокируется. */
  onUnknown?: "allow" | "block";
  /** @deprecated Оставлено для совместимости. Сбой проверки всегда блокирует платёж. */
  onError?: "allow" | "block";
  /** Таймаут проверки, мс. По умолчанию 5000. */
  timeoutMs?: number;
  /** Колбэк на каждое решение (для логов/метрик). */
  onDecision?: (d: GuardDecision) => void;
  /** Своя реализация fetch (для тестов/окружений). */
  fetchImpl?: FetchLike;
}

export interface GuardDecision {
  url: string;
  decision: "allow" | "block";
  reason: string;
  trust: TrustVerdict;
}

export class PaymentBlockedError extends Error {
  url: string;
  trust: TrustVerdict;
  constructor(url: string, trust: TrustVerdict) {
    super(`PulseFeed blocked payment to ${url}: ${trust.verdict}${trust.flags?.length ? " [" + trust.flags.join(", ") + "]" : ""} — ${trust.advice ?? ""}`);
    this.name = "PaymentBlockedError";
    this.url = url;
    this.trust = trust;
  }
}

const DEFAULT_API = "https://pulsefeed.dev";
const VERDICTS: ReadonlySet<string> = new Set(["safe", "caution", "avoid", "unknown"]);

/** PulseFeed недоступен или ответил не тем: HTTP-ошибка, таймаут, не-JSON, чужая форма ответа. */
export class PulseFeedUnavailableError extends Error {
  status?: number;
  constructor(msg: string, status?: number) { super(msg); this.name = "PulseFeedUnavailableError"; this.status = status; }
}

function urlOf(input: any): string {
  if (typeof input === "string") return input;
  if (input && typeof input === "object") {
    if (typeof input.url === "string") return input.url;      // Request
    if (typeof input.href === "string") return input.href;    // URL
  }
  return String(input ?? "");
}

/** Лёгкая проверка эндпоинта через бесплатный PulseFeed /verify (кэш последнего краула). */
export async function verify(
  endpoint: string,
  opts: { apiUrl?: string; timeoutMs?: number; fetchImpl?: FetchLike } = {},
): Promise<TrustVerdict> {
  const api = (opts.apiUrl ?? DEFAULT_API).replace(/\/$/, "");
  const f: FetchLike = opts.fetchImpl ?? (globalThis as any).fetch;
  if (!f) throw new Error("global fetch недоступен — передайте fetchImpl (Node 18+ или полифилл)");
  const ms = opts.timeoutMs ?? 5000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  // Таймаут срабатывает и тогда, когда fetchImpl не реагирует на abort (гонка с сигналом), и на чтении тела.
  const timedOut = new Promise<never>((_, rej) => ctrl.signal.addEventListener("abort", () => rej(new PulseFeedUnavailableError(`PulseFeed request timed out after ${ms} ms`)), { once: true }));
  const withTimeout = <T,>(p: Promise<T>): Promise<T> => Promise.race([p, timedOut]);
  try {
    let r: any;
    try {
      r = await withTimeout(Promise.resolve(f(`${api}/verify?endpoint=${encodeURIComponent(endpoint)}`, { signal: ctrl.signal, headers: { accept: "application/json" } })));
    } catch (e: any) {
      // Сетевая ошибка и таймаут — тоже «PulseFeed недоступен», а не голое исключение fetch:
      // потребитель ловит ОДИН класс (контролёр показал, что TypeError/AbortError уходили наружу как есть).
      if (e instanceof PulseFeedUnavailableError) throw e;
      const aborted = ctrl.signal.aborted || e?.name === "AbortError" || e?.name === "TimeoutError";
      throw new PulseFeedUnavailableError(aborted ? `PulseFeed request timed out after ${ms} ms` : `PulseFeed request failed: ${e?.message ?? String(e)}`);
    }
    // ⛔ Ошибка проверки ≠ вердикт «неизвестен». 21.09.2026 контролёр воспроизвёл: HTTP 503
    // возвращался как unknown, onError не срабатывал, и с onError:"block" оплата всё равно шла.
    // Теперь любая неисправность — исключение, которое guardFetch направляет в политику onError.
    if (!r || typeof r.ok !== "boolean") throw new PulseFeedUnavailableError("PulseFeed fetch returned no Response");
    if (!r.ok) throw new PulseFeedUnavailableError(`PulseFeed HTTP ${r.status}`, r.status);
    let j: any;
    try { j = await withTimeout(Promise.resolve(r.json())); } catch (e) { if (e instanceof PulseFeedUnavailableError) throw e; throw new PulseFeedUnavailableError("PulseFeed returned non-JSON", r.status); }
    if (!j || typeof j !== "object" || typeof j.known !== "boolean" || !VERDICTS.has(j.verdict)) {
      throw new PulseFeedUnavailableError("PulseFeed returned an unexpected body", r.status);
    }
    return { ...j, ...paymentAdvice(j, endpoint) } as TrustVerdict;
  } finally {
    clearTimeout(timer);
    timedOut.catch(() => {});   // не оставлять необработанное отклонение, если гонку выиграл ответ
  }
}

/**
 * Оборачивает платёжный fetch проверкой доверия ПЕРЕД оплатой.
 * Блокирует запрос (PaymentBlockedError) к рискованным эндпоинтам по политике.
 */
export function guardFetch(innerFetch: FetchLike, opts: GuardOptions = {}): FetchLike {
  const block = new Set<Verdict>(opts.block ?? ["avoid"]);
  return async function guardedFetch(input: any, init?: any): Promise<any> {
    const url = urlOf(input);
    let trust: TrustVerdict;
    try {
      trust = await verify(url, { apiUrl: opts.apiUrl, timeoutMs: opts.timeoutMs, fetchImpl: opts.fetchImpl });
    } catch (e) {
      trust = { endpoint: url, known: false, ...paymentAdvice(undefined, url),
        advice: `Withhold payment. Registry unavailable: ${e instanceof Error ? e.message : String(e)}` };
      opts.onDecision?.({ url, decision: "block", reason: "verify-error", trust });
      throw new PaymentBlockedError(url, trust);
    }
    const decision = trust.recommendation === "eligible_for_review" && !block.has(trust.verdict) ? "allow" : "block";
    const reason = decision === "allow" ? "ok" : `verdict:${trust.verdict}`;
    opts.onDecision?.({ url, decision, reason, trust });
    if (decision === "block") throw new PaymentBlockedError(url, trust);
    // x402-fetch v1 spreads init.headers during its authorized retry. Native
    // Headers and tuples must first become a plain record. Keep a Request's
    // recovery key through an explicit init override; reject conflicting keys.
    const fromRequest = typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined;
    if (!fromRequest && init?.headers === undefined) return innerFetch(input, init);
    const normalized = new Headers(init?.headers === undefined ? fromRequest : init.headers);
    const saved = fromRequest?.get("X-PAYMENT-RECOVERY-KEY");
    const provided = normalized.get("X-PAYMENT-RECOVERY-KEY");
    if (saved && provided && saved !== provided) throw new Error("conflicting_recovery_keys");
    if (saved && !provided) normalized.set("X-PAYMENT-RECOVERY-KEY", saved);
    const headers: Record<string,string> = Object.create(null);
    normalized.forEach((value,key) => { headers[key]=value; });
    return innerFetch(input, {...init, headers});
  };
}
