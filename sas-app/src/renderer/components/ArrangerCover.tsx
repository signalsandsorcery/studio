/**
 * ArrangerCover — the opaque, on-brand surface that stands in for the embedded
 * arranger whenever the iframe must not be seen.
 *
 * The arranger column is an iframe of the gateway-hosted SPA. Three things
 * would otherwise leak browser-ness into the app: the white first paint before
 * the SPA's CSS lands, the SPA's own unstyled "sign in from the app" notice,
 * and — worst — Chrome's network-error page whenever the SPA can't be reached
 * (offline launch, gateway down, a dead `sas.arranger.url` dev override). The
 * app-level signup gate does NOT catch that last one: it deliberately stands
 * down when the profile check fails as 'unreachable' so an offline launch can't
 * lock a registered user out of an otherwise-local app.
 *
 * So this cover is opaque (never a translucent scrim) and wears the app's own
 * system: sas-* palette, JetBrains Mono, and an arcane backdrop drawn from the
 * same session pool as the project selector and binding modal
 * (useArcaneBackgrounds — 'arranger' gets its own unique image).
 *
 * Sign in is a real button here, not a duplicate of the app gate: in the
 * offline/unreachable case the app gate is suppressed, so this is the only
 * affordance on screen.
 */
import { useArcaneBackgrounds } from '../hooks/useArcaneBackgrounds';

export type ArrangerCoverVariant = 'connecting' | 'signed_out' | 'unreachable';

interface ArrangerCoverProps {
  variant: ArrangerCoverVariant;
  /** Target URL — shown only in 'unreachable' copy, so a bad dev override is debuggable. */
  url: string;
  /** Starts the app's Clerk sign-in (the same action the app-level gate dispatches). */
  onSignIn: () => void;
  /** True while the browser OAuth handoff is outstanding. */
  isAuthenticating: boolean;
  /** Remount the iframe and restart the handshake watchdog. */
  onRetry: () => void;
}

function Spinner(): JSX.Element {
  return (
    <svg className="animate-spin h-4 w-4" fill="none" viewBox="0 0 24 24" aria-hidden="true">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path
        className="opacity-75"
        fill="currentColor"
        d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
      />
    </svg>
  );
}

export function ArrangerCover({
  variant,
  url,
  onSignIn,
  isAuthenticating,
  onRetry,
}: ArrangerCoverProps): JSX.Element {
  const { getBackgroundStyle } = useArcaneBackgrounds();
  const arcaneUrl =
    (getBackgroundStyle('arranger') as Record<string, string>)['--arcane-bg'] ?? 'none';

  const heading =
    variant === 'unreachable' ? 'Arranger unreachable' : 'Cloud Arranger';

  return (
    <div
      className="absolute inset-0 z-10 flex items-center justify-center bg-sas-bg font-mono select-none"
      data-testid="arranger-cover"
      data-variant={variant}
      role="status"
      aria-live="polite"
    >
      {/* Arcane backdrop — same treatment as .accordion-arcane-bg (cover, 0.12) */}
      <div
        className="absolute inset-0 pointer-events-none"
        style={{
          backgroundImage: arcaneUrl,
          backgroundSize: 'cover',
          backgroundPosition: 'center',
          backgroundRepeat: 'no-repeat',
          opacity: 0.12,
        }}
      />
      {/* Vignette so the copy stays legible over any image */}
      <div
        className="absolute inset-0 pointer-events-none"
        style={{
          background:
            'radial-gradient(ellipse at center, transparent 25%, rgba(5,6,8,0.92) 95%)',
        }}
      />

      <div className="relative max-w-xs px-6 text-center">
        <h2 className="text-sas-accent text-sm font-bold uppercase tracking-[0.18em] mb-3">
          {heading}
        </h2>

        {variant === 'connecting' && (
          <div className="flex items-center justify-center gap-2 text-sas-muted text-xs">
            <Spinner />
            <span>Linking to your session…</span>
          </div>
        )}

        {variant === 'signed_out' && (
          <>
            <p className="text-sas-muted text-xs leading-relaxed mb-5">
              Sign in to reach your cloud arrangements, mixes, and Ableton exports.
            </p>
            {isAuthenticating ? (
              <div className="flex items-center justify-center gap-2 text-sas-muted text-xs">
                <Spinner />
                <span>Waiting for browser login…</span>
              </div>
            ) : (
              <button
                className="px-4 py-1.5 rounded-sm border border-sas-accent text-sas-accent text-xs uppercase tracking-wider hover:bg-sas-accent hover:text-sas-bg transition-colors"
                onClick={onSignIn}
              >
                Sign in
              </button>
            )}
          </>
        )}

        {variant === 'unreachable' && (
          <>
            <p className="text-sas-muted text-xs leading-relaxed mb-3">
              Can&apos;t reach the arranger — check your connection. Everything in the
              composer keeps working offline.
            </p>
            <p
              className="text-sas-muted/60 text-[10px] break-all mb-5"
              title={url}
            >
              {url}
            </p>
            <button
              className="px-4 py-1.5 rounded-sm border border-sas-border text-sas-muted text-xs uppercase tracking-wider hover:text-sas-text hover:border-sas-accent transition-colors"
              onClick={onRetry}
            >
              Retry
            </button>
          </>
        )}
      </div>
    </div>
  );
}
