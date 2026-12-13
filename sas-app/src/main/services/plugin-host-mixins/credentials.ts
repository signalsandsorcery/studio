import {
  PluginError,
  type PluginCredentialStatus,
  type PluginOAuth2AuthorizeRequest,
} from '../../../shared/types/plugin-sdk.types';
import type { PluginHostImplCore } from '../plugin-host-impl';
import {
  cancelFlow,
  exchangeAuthorizationCode,
  getPendingAuthorizeUrl,
  getPendingRequest,
  isFlowActive,
  parseLoopbackRedirect,
  refreshTokens,
  runAuthorizationCodeFlow,
  type OAuth2FlowRequest,
  type OAuth2TokenPayload,
} from '../plugin-oauth2-service';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/**
 * The credentials mixin composes OUTSIDE ScopedDataMethods in the
 * plugin-host-impl chain, so `this` carries the secret-storage methods at
 * runtime; the constraint makes TypeScript see them too.
 */
type SecretCapable = PluginHostImplCore & {
  storeSecret(key: string, value: string): Promise<void>;
  getSecret(key: string): Promise<string | null>;
  deleteSecret(key: string): Promise<void>;
};

/** Secret keys are namespaced per provider under the plugin's own secrets. */
const profileKey = (providerId: string): string => `cred:${providerId}:profile`;
const tokensKey = (providerId: string): string => `cred:${providerId}:tokens`;

/** Refresh this many ms before expiry so a token never lapses mid-request. */
const TOKEN_REFRESH_SKEW_MS = 30_000;

/**
 * Persisted token record. Carries the token endpoint + credential FIELD NAMES
 * (never values — those stay in the profile secret) so `oauth2GetAccessToken`
 * can refresh without the panel re-supplying the authorize request.
 */
interface StoredTokens {
  access_token: string;
  refresh_token?: string;
  /** Epoch ms; absent when the provider returned no expires_in. */
  expires_at?: number;
  token_type?: string;
  scope?: string;
  token_url: string;
  client_id_field: string;
  client_secret_field: string;
}

function assertProviderId(providerId: string): void {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/iu.test(providerId)) {
    throw new PluginError(
      'VALIDATION_ERROR',
      `Invalid providerId "${providerId}": use a short alphanumeric/dash/underscore id.`
    );
  }
}

function toStoredTokens(
  payload: OAuth2TokenPayload,
  req: PluginOAuth2AuthorizeRequest,
  previousRefreshToken?: string
): StoredTokens {
  return {
    access_token: payload.access_token,
    // Providers may rotate OR omit the refresh_token on refresh — keep the
    // old one when omitted so the NEXT refresh still works.
    refresh_token: payload.refresh_token ?? previousRefreshToken,
    expires_at:
      typeof payload.expires_in === 'number' ? Date.now() + payload.expires_in * 1000 : undefined,
    token_type: payload.token_type,
    scope: payload.scope,
    token_url: req.tokenUrl,
    client_id_field: req.clientIdField ?? 'client_id',
    client_secret_field: req.clientSecretField ?? 'client_secret',
  };
}

/**
 * BYO-credential management for PluginHostImpl (SDK 3.7.0): per-provider
 * credential profiles + a generic OAuth2 authorization-code flow, all stored
 * under the plugin's own `plugin_secrets` rows. The browser/loopback dance
 * lives in `plugin-oauth2-service.ts`; this mixin owns capability gating,
 * persistence, and status derivation. Raw refresh_token / client_secret never
 * cross to the renderer — only the short-lived access token does
 * (`oauth2GetAccessToken`), which the plugin passes as a header to the
 * equally-gated `httpRequest` / `downloadFile`.
 */
export function CredentialMethods<TBase extends GConstructor<SecretCapable>>(Base: TBase) {
  return class extends Base {

  /** Last refresh failure per provider — drives the 'expired' status. */
  private readonly credentialRefreshFailures: Map<string, string> = new Map();

  private credentialFlowKey(providerId: string): string {
    return `${this.pluginId}:${providerId}`;
  }

  private async readStoredTokens(providerId: string): Promise<StoredTokens | null> {
    const raw = await this.getSecret(tokensKey(providerId));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as StoredTokens;
    } catch {
      // Unparseable token record = corrupt state; treat as absent.
      return null;
    }
  }

  async credentialSetProfile(providerId: string, fields: Record<string, string>): Promise<void> {
    assertProviderId(providerId);
    if (!fields || Object.keys(fields).length === 0) {
      throw new PluginError('VALIDATION_ERROR', 'Credential profile must contain at least one field.');
    }
    for (const [k, v] of Object.entries(fields)) {
      if (typeof v !== 'string') {
        throw new PluginError('VALIDATION_ERROR', `Credential field "${k}" must be a string.`);
      }
    }
    await this.storeSecret(profileKey(providerId), JSON.stringify(fields));
  }

  async credentialGetProfile(providerId: string): Promise<Record<string, string> | null> {
    assertProviderId(providerId);
    const raw = await this.getSecret(profileKey(providerId));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as Record<string, string>;
    } catch {
      return null;
    }
  }

  async credentialDeleteProfile(providerId: string): Promise<void> {
    assertProviderId(providerId);
    cancelFlow(this.credentialFlowKey(providerId));
    this.credentialRefreshFailures.delete(providerId);
    await this.deleteSecret(tokensKey(providerId));
    await this.deleteSecret(profileKey(providerId));
  }

  async credentialGetStatus(providerId: string): Promise<PluginCredentialStatus> {
    assertProviderId(providerId);
    const flowKey = this.credentialFlowKey(providerId);
    const profile = await this.credentialGetProfile(providerId);
    if (!profile) {
      return { state: 'unconfigured', profileFields: [] };
    }
    const profileFields = Object.keys(profile);

    if (isFlowActive(flowKey)) {
      return {
        state: 'authorizing',
        profileFields,
        // Re-arms the flow timeout — the panel's "copy link" fallback.
        authorizeUrl: getPendingAuthorizeUrl(flowKey) ?? undefined,
      };
    }

    const tokens = await this.readStoredTokens(providerId);
    if (!tokens) {
      return { state: 'key-only', profileFields };
    }

    const refreshError = this.credentialRefreshFailures.get(providerId);
    const expired = tokens.expires_at !== undefined && tokens.expires_at <= Date.now();
    if (refreshError || (expired && !tokens.refresh_token)) {
      return { state: 'expired', profileFields, expiresAt: tokens.expires_at, error: refreshError };
    }
    return { state: 'connected', profileFields, expiresAt: tokens.expires_at };
  }

  async oauth2Authorize(req: PluginOAuth2AuthorizeRequest): Promise<PluginCredentialStatus> {
    assertProviderId(req.providerId);
    // Same manifest gate as every other egress path.
    this.assertHostAllowed(req.authorizeUrl);
    this.assertHostAllowed(req.tokenUrl);
    try {
      parseLoopbackRedirect(req.redirectUri);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new PluginError('VALIDATION_ERROR', msg);
    }

    const profile = await this.credentialGetProfile(req.providerId);
    const clientIdField = req.clientIdField ?? 'client_id';
    const clientSecretField = req.clientSecretField ?? 'client_secret';
    const clientId = profile?.[clientIdField];
    if (!clientId) {
      throw new PluginError(
        'VALIDATION_ERROR',
        `Credential profile for "${req.providerId}" is missing "${clientIdField}". Store it with credentialSetProfile first.`
      );
    }

    const flowRequest: OAuth2FlowRequest = {
      flowKey: this.credentialFlowKey(req.providerId),
      authorizeUrl: req.authorizeUrl,
      tokenUrl: req.tokenUrl,
      clientId,
      clientSecret: profile?.[clientSecretField],
      redirectUri: req.redirectUri,
      scopes: req.scopes,
      extraAuthParams: req.extraAuthParams,
      timeoutMs: req.timeoutMs,
    };

    try {
      const payload = await runAuthorizationCodeFlow(flowRequest);
      this.credentialRefreshFailures.delete(req.providerId);
      await this.storeSecret(
        tokensKey(req.providerId),
        JSON.stringify(toStoredTokens(payload, req))
      );
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new PluginError('ENGINE_ERROR', `Authorization failed: ${msg}`, {
        providerId: req.providerId,
      });
    }
    return this.credentialGetStatus(req.providerId);
  }

  /**
   * OOB fallback: the user's credential registers the provider's own display
   * page as redirect (no loopback callback ever arrives), so they paste the
   * shown code here. Requires the pending flow started by `oauth2Authorize`
   * — that call carries the endpoint/credential context this one lacks.
   */
  async oauth2CompleteWithCode(providerId: string, code: string): Promise<PluginCredentialStatus> {
    assertProviderId(providerId);
    if (!code || !code.trim()) {
      throw new PluginError('VALIDATION_ERROR', 'Authorization code must not be empty.');
    }
    const flowKey = this.credentialFlowKey(providerId);
    const pending = getPendingRequest(flowKey);
    if (!pending) {
      throw new PluginError(
        'VALIDATION_ERROR',
        `No authorization in progress for "${providerId}". Call oauth2Authorize first, then paste the code.`
      );
    }

    try {
      const payload = await exchangeAuthorizationCode(pending, code.trim());
      // The loopback flow is superseded — tear it down before persisting.
      cancelFlow(flowKey);
      this.credentialRefreshFailures.delete(providerId);
      const reqShape: PluginOAuth2AuthorizeRequest = {
        providerId,
        authorizeUrl: pending.authorizeUrl,
        tokenUrl: pending.tokenUrl,
        redirectUri: pending.redirectUri,
      };
      await this.storeSecret(tokensKey(providerId), JSON.stringify(toStoredTokens(payload, reqShape)));
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new PluginError('ENGINE_ERROR', `Authorization failed: ${msg}`, { providerId });
    }
    return this.credentialGetStatus(providerId);
  }

  /**
   * The provider access token, refreshed transparently (single-flight) when
   * near expiry. Returns null when there are no tokens (unconfigured /
   * key-only) OR when refresh fails — callers re-check credentialGetStatus,
   * which then reports 'expired' with the refresh error.
   */
  async oauth2GetAccessToken(providerId: string): Promise<string | null> {
    assertProviderId(providerId);
    const tokens = await this.readStoredTokens(providerId);
    if (!tokens) return null;

    const nearExpiry =
      tokens.expires_at !== undefined && tokens.expires_at - Date.now() <= TOKEN_REFRESH_SKEW_MS;
    if (!nearExpiry) return tokens.access_token;
    if (!tokens.refresh_token) {
      // No refresh path: hand back the (possibly stale) token so the request
      // proceeds and earns a real 401 — mirrors getValidAuthToken's policy.
      return tokens.access_token;
    }

    const profile = await this.credentialGetProfile(providerId);
    const clientId = profile?.[tokens.client_id_field];
    if (!clientId) {
      this.credentialRefreshFailures.set(providerId, 'Credential profile no longer has a client id.');
      return null;
    }

    try {
      const payload = await refreshTokens(
        this.credentialFlowKey(providerId),
        {
          tokenUrl: tokens.token_url,
          clientId,
          clientSecret: profile?.[tokens.client_secret_field],
        },
        tokens.refresh_token
      );
      const next: StoredTokens = {
        ...toStoredTokens(
          payload,
          {
            providerId,
            authorizeUrl: '',
            tokenUrl: tokens.token_url,
            redirectUri: '',
            clientIdField: tokens.client_id_field,
            clientSecretField: tokens.client_secret_field,
          },
          tokens.refresh_token
        ),
      };
      await this.storeSecret(tokensKey(providerId), JSON.stringify(next));
      this.credentialRefreshFailures.delete(providerId);
      return next.access_token;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      console.warn(`[PluginHost:${this.pluginId}] token refresh failed for ${providerId}:`, msg);
      this.credentialRefreshFailures.set(providerId, msg);
      return null;
    }
  }

  /** Drop tokens (back to 'key-only'); the profile survives for re-connect. */
  async oauth2Disconnect(providerId: string): Promise<void> {
    assertProviderId(providerId);
    cancelFlow(this.credentialFlowKey(providerId));
    this.credentialRefreshFailures.delete(providerId);
    await this.deleteSecret(tokensKey(providerId));
  }
  };
}
