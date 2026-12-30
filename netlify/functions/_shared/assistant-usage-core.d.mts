export const DEFAULT_USER_DAILY_LIMIT: number
export const DEFAULT_PRODUCT_DAILY_LIMIT: number
export function parseLimit(raw: unknown, fallback: number): number
export function resolveLimits(
  env: Record<string, string | undefined>,
  product: string,
): { userDailyLimit: number; productDailyLimit: number }
export function dayKeySaoPaulo(date?: Date): string
export function secondsUntilSaoPauloMidnight(date?: Date): number
export const MODEL_PRICES_USD_PER_1M: Record<
  string,
  { input: number; cachedInput: number; output: number }
>
export function priceForModel(
  model: string,
  env?: Record<string, string | undefined>,
): { input: number; cachedInput: number; output: number; source: string } | null
export function estimateCostUsd(
  model: string,
  usage: { promptTokens?: number; completionTokens?: number; cachedTokens?: number },
  env?: Record<string, string | undefined>,
): { estimatedCostUsd: number | null; priceKnown: boolean }
export function decideCap(input: {
  userCount: number
  productCount: number
  userDailyLimit: number
  productDailyLimit: number
}): { allowed: boolean; reason: string | null }
export function hashSubject(product: string, subjectId: string): string
export function hashConversation(conversationId?: string | null): string | null
export function buildUsageLog(fields?: Record<string, unknown>): Record<string, unknown>
