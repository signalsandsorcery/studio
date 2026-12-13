/** Runtime config — env-overridable, sane production defaults. */

// Clerk publishable keys are pk_live_ + base64(frontendApi + '$'); this
// default targets the platform instance (clerk.signalsandsorceryapi.com).
export const CLERK_PUBLISHABLE_KEY: string =
  import.meta.env.VITE_CLERK_PUBLISHABLE_KEY ||
  'pk_live_Y2xlcmsuc2lnbmFsc2FuZHNvcmNlcnlhcGkuY29tJA==';

// 'same-origin' (the gateway-hosted build) → relative fetches, zero CORS.
const rawGateway = import.meta.env.VITE_GATEWAY_URL as string | undefined;
export const GATEWAY_URL: string =
  rawGateway === 'same-origin' ? '' : rawGateway || 'https://sas-gateway.fly.dev';

/** JWT template that mints gateway-audience ('sas-api') session tokens. */
export const CLERK_JWT_TEMPLATE: string =
  import.meta.env.VITE_CLERK_JWT_TEMPLATE || 'sas-api';
