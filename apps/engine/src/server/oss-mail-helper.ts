import nodemailer from 'nodemailer';

export interface OssMailResult {
  success: boolean;
  skipped?: boolean;
  error?: string;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function cleanEnvValue(raw: string | undefined): string {
  const trimmed = (raw || '').trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Sends a member invitation/welcome email via SMTP using APP_MAIL_* env vars.
 * Gracefully skips when SMTP is not configured so local/dev setups never break.
 */
export async function sendOssMemberInviteEmail(params: {
  to: string;
  roleLabel: string;
  invitedByEmail: string;
  accessUrl: string;
  workspaceName?: string;
}): Promise<OssMailResult> {
  const host = cleanEnvValue(process.env.APP_MAIL_HOST);
  const port = Number.parseInt(cleanEnvValue(process.env.APP_MAIL_PORT) || '587', 10);
  const username = cleanEnvValue(process.env.APP_MAIL_USERNAME);
  const password = cleanEnvValue(process.env.APP_MAIL_PASSWORD);
  const encryption = cleanEnvValue(process.env.APP_MAIL_ENCRYPTION).toLowerCase();
  const fromName = cleanEnvValue(process.env.APP_MAIL_FROM_NAME) || 'Employee Agents';
  const fromAddress = cleanEnvValue(process.env.APP_MAIL_FROM_ADDRESS) || username;

  if (!host || !username || !password) {
    console.warn(
      `[oss-mail] SMTP configuration incomplete (host=${host || 'missing'}, username=${username || 'missing'}). Skipping invite email.`
    );
    return {
      success: false,
      skipped: true,
      error: 'SMTP is not configured (APP_MAIL_HOST, APP_MAIL_USERNAME, APP_MAIL_PASSWORD).'
    };
  }

  const workspaceLabel = (params.workspaceName || 'Employee Agents').trim();
  const safeWorkspace = escapeHtml(workspaceLabel);
  const safeInviter = escapeHtml(params.invitedByEmail);
  const safeRole = escapeHtml(params.roleLabel);
  const safeUrl = escapeHtml(params.accessUrl);
  const subject = `You've been added to ${workspaceLabel} as ${params.roleLabel}`;

  const text = [
    `Hello,`,
    ``,
    `${params.invitedByEmail} has added you to ${workspaceLabel} with the role: ${params.roleLabel}.`,
    ``,
    `Open workspace: ${params.accessUrl}`,
    ``
  ].join('\n');

  const html = `<!doctype html>
<html>
<body style="margin:0;padding:0;background:#ffffff;color:#111827;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;">
    <tr>
      <td align="center" style="padding:32px 16px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;text-align:left;">
          <tr>
            <td style="padding-bottom:20px;border-bottom:1px solid #e5e7eb;font-size:14px;font-weight:600;color:#111827;letter-spacing:-0.01em;">
              ${safeWorkspace}
            </td>
          </tr>
          <tr>
            <td style="padding-top:24px;">
              <h1 style="margin:0 0 12px;font-size:20px;font-weight:600;line-height:1.3;color:#111827;letter-spacing:-0.02em;">
                You have been added to ${safeWorkspace}
              </h1>
              <p style="margin:0;font-size:14px;line-height:1.6;color:#374151;">
                <strong style="color:#111827;">${safeInviter}</strong> added you to
                <strong style="color:#111827;">${safeWorkspace}</strong> as ${safeRole}.
              </p>
              <p style="margin:24px 0 0;">
                <a href="${safeUrl}" style="display:inline-block;padding:10px 18px;background:#111827;color:#ffffff;font-size:14px;font-weight:500;text-decoration:none;border-radius:6px;">
                  Open workspace
                </a>
              </p>
            </td>
          </tr>
          <tr>
            <td style="padding-top:24px;border-top:1px solid #f3f4f6;">
              <p style="margin:16px 0 4px;font-size:12px;line-height:1.5;color:#6b7280;">
                If the button does not work, copy and paste this link into your browser:
              </p>
              <p style="margin:0;font-size:12px;line-height:1.5;color:#4b5563;word-break:break-all;">
                <a href="${safeUrl}" style="color:#4b5563;text-decoration:underline;">${safeUrl}</a>
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  try {
    const secure = port === 465 || encryption === 'ssl';
    const transporter = nodemailer.createTransport({
      host,
      port: Number.isFinite(port) ? port : 587,
      secure,
      auth: { user: username, pass: password },
      tls: { rejectUnauthorized: false }
    });

    const info = await transporter.sendMail({
      from: `"${fromName}" <${fromAddress}>`,
      to: params.to,
      subject,
      text,
      html
    });
    console.info(`[oss-mail] Invite email sent to ${params.to} [id=${info.messageId || 'n/a'}]`);
    return { success: true };
  } catch (err) {
    console.error('[oss-mail] Failed to send invite email:', err);
    return {
      success: false,
      error: err instanceof Error ? err.message : 'Failed to dispatch invite email.'
    };
  }
}
