import type React from 'react';

export interface GovernanceExtensionProps {
  actorRole: number;
  ownerRoleCode: number;
  formatEpoch: (ms: number | null) => string;
}

export const GovernanceExtension: React.ComponentType<GovernanceExtensionProps> | null = null;
