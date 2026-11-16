import type http from 'http';

export type WorkspaceRole = 'owner' | 'admin' | 'member';

/**
 * Checks whether an actor's workspace role satisfies one of the allowed roles.
 */
export function hasRequiredWorkspaceRole(
  role: WorkspaceRole,
  allowedRoles: readonly WorkspaceRole[]
): boolean {
  return allowedRoles.includes(role);
}

/**
 * Enforces workspace RBAC on an HTTP response. Writes 403 Forbidden and returns false
 * when the caller's role is insufficient.
 */
export function enforceWorkspaceRole(
  res: http.ServerResponse,
  role: WorkspaceRole,
  allowedRoles: readonly WorkspaceRole[],
  actionLabel: string
): boolean {
  if (hasRequiredWorkspaceRole(role, allowedRoles)) {
    return true;
  }
  res.statusCode = 403;
  res.setHeader('Content-Type', 'application/json');
  res.end(
    JSON.stringify({
      success: false,
      error: `Forbidden: role "${role}" is not permitted to ${actionLabel}.`
    })
  );
  return false;
}
