// Keep the API and the independently distributed clients in byte-for-byte sync.
// Liveness describes the challenge. Only a fresh, receiver-bound registry observation supports review.
export type SpendVerdict = "safe" | "caution" | "avoid" | "unknown";
export type SpendDecision = "eligible_for_review" | "abstain" | "do_not_pay";
type Registry = Record<string, any>;
export interface CurrentChallenge {
  valid: boolean | null;
  resource?: string;
  payTo?: string;
  network?: string;
  asset?: string;
  offers?: number;
}

function sameUrl(left: unknown, right: string): boolean {
  if (typeof left !== "string") return false;
  try {
    const a = new URL(left), b = new URL(right);
    return ["http:", "https:"].includes(a.protocol) && !a.username && !a.password &&
      !a.hash && !b.hash && a.href === b.href;
  } catch { return false; }
}

function baseMainnet(network: unknown): boolean {
  return typeof network === "string" && ["base", "eip155:8453"].includes(network.toLowerCase());
}

function fresh(stamp: unknown, now: number): boolean {
  if (typeof stamp !== "string") return false;
  const age = now - Date.parse(stamp);
  return age >= 0 && age < 168 * 3_600_000;
}

export function paymentAdvice(data: unknown, endpoint: string, current?: CurrentChallenge, now = Date.now()) {
  const v: Registry = data && typeof data === "object" && !Array.isArray(data) ? data : {};
  const registryVerdict: SpendVerdict | null = ["safe", "caution", "avoid", "unknown"].includes(v.verdict) ? v.verdict : null;
  function result(verdict: SpendVerdict, recommendation: SpendDecision, advice: string) {
    return { verdict, registryVerdict, recommendation, advice };
  }
  if (registryVerdict === "avoid" || v.registryVerdict === "avoid" || v.recommendation === "do_not_pay" || v.riskLevel === "high" || current?.valid === false)
    return result("avoid", "do_not_pay", "Do not pay. The registry reports high risk or the current response has no valid payment challenge.");
  if (registryVerdict === "caution")
    return result("caution", "abstain", "Withhold payment. The registry records unresolved caveats.");
  const address = v.verifiedPayTo;
  const evidence = registryVerdict === "safe" && v.known === true && v.probed === true && v.live === true &&
    v.band === "verified" && v.verifiedEvidence === true && v.riskLevel === "clean" && v.receiverProfile === "established" &&
    typeof v.score === "number" && Number.isFinite(v.score) && v.score >= 85 && v.score <= 100 &&
    v.freshness?.stale === false && v.freshness?.reason === null && !v.checkFailed && !v.error &&
    Array.isArray(v.flags) && v.flags.length === 0 && fresh(v.lastChecked, now) && fresh(v.verifiedReceiverAt, now) &&
    (!("registryVerdict" in v) || v.registryVerdict === "safe") &&
    (!("recommendation" in v) || v.recommendation === "eligible_for_review") &&
    typeof address === "string" && /^0x[0-9a-f]{40}$/i.test(address) && !/^0x0{40}$/i.test(address) && baseMainnet(v.verifiedNetwork) &&
    sameUrl(v.endpoint, endpoint);
  if (!evidence)
    return result("unknown", "abstain", "Withhold payment. Fresh verified evidence for this endpoint and receiver is incomplete or inconsistent. Automatic eligibility requires a Base mainnet observation.");
  if (current && (current.valid !== true || current.offers !== 1 || !sameUrl(current.resource, endpoint) ||
      !baseMainnet(current.network) || typeof current.asset !== "string" ||
      current.asset.toLowerCase() !== "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" || typeof current.payTo !== "string" || current.payTo.toLowerCase() !== address.toLowerCase()))
    return result("unknown", "abstain", "Withhold payment. The current offer cannot be matched to the verified resource, Base USDC asset and receiver.");
  return result("safe", "eligible_for_review", "Verified observations support reviewing this offer. Confirm the price and terms before authorizing.");
}
