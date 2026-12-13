/**
 * Track Role Icon Component
 *
 * Renders instrument/role icons using react-icons with the SAS color scheme.
 * Each instrument type has a unique icon for easy visual identification.
 */

import React from 'react';
import { IconType } from 'react-icons';
import {
  FaQuestion,
  FaDrum,
  FaGuitar,
  FaMicrophone,
  FaBell,
} from 'react-icons/fa';
import {
  GiPianoKeys,
  GiWaveStrike,
  GiViolin,
  GiTrumpet,
  GiSaxophone,
  GiHarp,
  GiLightningFrequency,
  GiMusicalNotes,
  GiBootKick,
  GiDrumKit,
  GiTambourine,
  GiSoundWaves,
  GiSparkles,
} from 'react-icons/gi';
import { TbWaveSine } from 'react-icons/tb';
import { BsSoundwave } from 'react-icons/bs';

import type { InstrumentType } from '../../music-engine/constants/instrument-classification';

/**
 * Map of instrument types to their react-icon components
 */
const ICON_MAP: Record<InstrumentType, IconType> = {
  // Melodic
  'bass': FaGuitar,
  'keys': GiPianoKeys,
  'lead': TbWaveSine,
  'pads': GiWaveStrike,
  'strings': GiViolin,
  'brass': GiTrumpet,
  'winds': GiSaxophone,
  'bells': FaBell,
  'plucked': GiHarp,
  'arp': GiLightningFrequency,
  'chords': GiMusicalNotes,

  // Rhythmic
  'drums': GiDrumKit,
  'kicks': GiBootKick,
  'snares': FaDrum,
  'hats': BsSoundwave,
  '808s': GiBootKick,
  'perc': GiTambourine,
  'cymbals': GiSparkles,  // Use sparkles for cymbals crash effect

  // Atmospheric
  'atmospheres': GiSoundWaves,
  'fx': GiSparkles,

  // Special
  'vocals': FaMicrophone,
  'unclassified': FaQuestion,
};

interface TrackRoleIconProps {
  /** The instrument type or role to display */
  role: string | null | undefined;
  /** Size in pixels (default: 16) */
  size?: number;
  /** Additional CSS classes */
  className?: string;
}

/**
 * Renders an icon for the given instrument role/type.
 * Uses green (sas-accent) color on dark background.
 */
export const TrackRoleIcon: React.FC<TrackRoleIconProps> = ({
  role,
  size = 16,
  className = '',
}) => {
  // Determine which icon to use
  const instrumentType = (role as InstrumentType) || 'unclassified';
  const IconComponent = ICON_MAP[instrumentType] || ICON_MAP['unclassified'];

  return (
    <IconComponent
      size={size}
      className={`text-sas-accent ${className}`}
    />
  );
};

export default TrackRoleIcon;
