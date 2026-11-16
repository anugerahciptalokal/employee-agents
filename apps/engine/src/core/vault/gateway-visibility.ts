import type { AIGatewayPublic } from '@employee-agents/contracts/types';
import type { WorkspaceRole } from '@employee-agents/contracts/auth';

/**
 * Strips sensitive gateway endpoint details (baseUrl, maskedKey, custom headers)
 * for non-privileged workspace members while preserving safe model-picker metadata.
 */
export function sanitizeGatewaysForRole(
  gateways: AIGatewayPublic[],
  role: WorkspaceRole
): AIGatewayPublic[] {
  if (role === 'owner' || role === 'admin') {
    return gateways;
  }
  return gateways.map((gw) => {
    const safe: AIGatewayPublic = {
      ...gw,
      baseUrl: '',
      maskedKey: ''
    };
    delete safe.headers;
    return safe;
  });
}
