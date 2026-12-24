/** Why the account's AI service refused: somebody has to sign in, or what the plan allows is used up. The words beside it are for people and may change. */
export type AiRefusal = 'SIGNED_OUT' | 'DAILY_LIMIT' | 'MONTHLY_LIMIT' | 'LIMIT';
