import React from 'react';

export interface ArcaneSpinnerProps {
  /** Visual size preset: xs (14px), sm (18px), md (28px), lg (52px) */
  size?: 'xs' | 'sm' | 'md' | 'lg';
  className?: string;
}

const PIXELS: Record<NonNullable<ArcaneSpinnerProps['size']>, number> = {
  xs: 14,
  sm: 18,
  md: 28,
  lg: 52,
};

/**
 * ArcaneSpinner — GPU-composited dual-ring clockwork astrolabe spinner.
 *
 * Uses pure `transform: rotate(...)` animations on SVG groups so it runs
 * entirely on the compositor thread with zero layout or paint overhead,
 * even alongside active WebAudio / AudioWorklet threads.
 */
export const ArcaneSpinner: React.FC<ArcaneSpinnerProps> = ({
  size = 'md',
  className = '',
}) => {
  const px = PIXELS[size];

  if (size === 'xs' || size === 'sm') {
    return (
      <svg
        width={px}
        height={px}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        className={`shrink-0 ${className}`}
      >
        <g className="sas-spin-cw" style={{ transformOrigin: '12px 12px' }}>
          <circle cx="12" cy="12" r="9.5" stroke="#243545" strokeWidth="1.75" />
          <path
            d="M12 2.5 A9.5 9.5 0 0 1 21.5 12"
            stroke="#E0A958"
            strokeWidth="2"
            strokeLinecap="round"
          />
          <circle cx="12" cy="2.5" r="1.3" fill="#F2C074" />
        </g>
        <path
          d="M12 7.2 C12.4 10.6 13.4 11.6 16.8 12 C13.4 12.4 12.4 13.4 12 16.8 C11.6 13.4 10.6 12.4 7.2 12 C10.6 11.6 11.6 10.6 12 7.2 Z"
          fill="#E0A958"
          className="sas-spin-ccw"
          style={{ transformOrigin: '12px 12px' }}
        />
      </svg>
    );
  }

  return (
    <svg
      width={px}
      height={px}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      className={`shrink-0 ${className}`}
    >
      {/* Outer compass dial & cardinal pips (clockwise on compositor) */}
      <g className="sas-spin-cw" style={{ transformOrigin: '32px 32px' }}>
        <circle cx="32" cy="32" r="26" stroke="#223242" strokeWidth="1.25" />
        <circle
          cx="32"
          cy="32"
          r="26"
          stroke="#E0A958"
          strokeWidth="1.8"
          strokeDasharray="30 52"
          strokeLinecap="round"
        />
        <line x1="32" y1="3" x2="32" y2="8" stroke="#F2C074" strokeWidth="1.4" strokeLinecap="round" />
        <line x1="56" y1="32" x2="61" y2="32" stroke="#AAB8C7" strokeWidth="1.4" strokeLinecap="round" />
        <line x1="32" y1="56" x2="32" y2="61" stroke="#F2C074" strokeWidth="1.4" strokeLinecap="round" />
        <line x1="3" y1="32" x2="8" y2="32" stroke="#AAB8C7" strokeWidth="1.4" strokeLinecap="round" />
        <circle cx="50.4" cy="13.6" r="1.5" fill="#E0A958" />
        <circle cx="13.6" cy="50.4" r="1.5" fill="#E0A958" />
      </g>

      {/* Inner alchemical brass astrolabe diamond (counter-clockwise on compositor) */}
      <g className="sas-spin-ccw" style={{ transformOrigin: '32px 32px' }}>
        <polygon
          points="32,14 50,32 32,50 14,32"
          stroke="#E0A958"
          strokeOpacity="0.85"
          strokeWidth="1.35"
          fill="rgba(224, 169, 88, 0.06)"
        />
        <circle cx="32" cy="32" r="10" stroke="#B5DFDE" strokeOpacity="0.4" strokeWidth="1.15" />
      </g>

      {/* Fixed central 4-point star */}
      <path
        d="M32 23.5 C32.65 29.9 34.1 31.35 40.5 32 C34.1 32.65 32.65 34.1 32 40.5 C31.35 34.1 29.9 32.65 23.5 32 C29.9 31.35 31.35 29.9 32 23.5 Z"
        fill="#F7FFFB"
      />
    </svg>
  );
};

/**
 * Signals & Sorcery Astrolabe Crest Emblem (static vector mark for TitleBar & Onboarding headers).
 */
export const ArcaneCrest: React.FC<{ size?: number; className?: string }> = ({
  size = 18,
  className = '',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 32 32"
    fill="none"
    aria-hidden="true"
    className={`shrink-0 ${className}`}
  >
    <circle cx="16" cy="16" r="13.5" stroke="#E0A958" strokeOpacity="0.72" strokeWidth="1.3" />
    <circle cx="16" cy="16" r="9.5" stroke="#2B3D4F" strokeWidth="1" />
    <polygon
      points="16,5.5 26.5,16 16,26.5 5.5,16"
      stroke="#AAB8C7"
      strokeOpacity="0.7"
      strokeWidth="1.15"
      fill="none"
    />
    <path
      d="M16 9.5 C16.5 14.4 17.6 15.5 22.5 16 C17.6 16.5 16.5 17.6 16 22.5 C15.5 17.6 14.4 16.5 9.5 16 C14.4 15.5 15.5 14.4 16 9.5 Z"
      fill="#E0A958"
    />
    <circle cx="16" cy="2.5" r="1.2" fill="#F2C074" />
    <circle cx="29.5" cy="16" r="1.1" fill="#AAB8C7" />
    <circle cx="16" cy="29.5" r="1.2" fill="#F2C074" />
    <circle cx="2.5" cy="16" r="1.1" fill="#AAB8C7" />
  </svg>
);

export default ArcaneSpinner;
