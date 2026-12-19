// Spanish invitation content. Pure rendering: never sends messages or reads settings.
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function createInvitationMessage({ email, link, expiresHours, requireTotp, sso, passwordLogin, isAdmin, brand, panel, accent = '#3652ee', side = '#172230' }) {
  const passwordInvite = !!(passwordLogin && link);
  const hours = Math.max(1, Math.ceil(Number(expiresHours) || 72));
  const duration = hours % 24 === 0
    ? `${hours / 24} ${hours === 24 ? 'día' : 'días'}`
    : `${hours} ${hours === 1 ? 'hora' : 'horas'}`;
  const buttonUrl = passwordInvite ? link : panel;
  const buttonLabel = passwordInvite ? 'Crear mi contraseña' : 'Abrir el panel';
  const preheader = passwordInvite
    ? 'Tu cuenta está lista. Crea tu contraseña para comenzar a administrar tus servidores.'
    : 'Tu cuenta está lista. Ingresa al panel para administrar tus servidores.';
  const intro = `Ya tienes acceso a ${brand}${isAdmin ? ' como administrador' : ''}, donde podrás consultar y administrar tus servidores.`;
  const ssoLine = sso ? (passwordInvite
    ? `También puedes iniciar sesión con «${sso}».`
    : `Inicia sesión con «${sso}» en el panel usando tu cuenta habitual de la empresa.`) : '';
  const totpLine = requireTotp
    ? 'En tu primer inicio de sesión deberás configurar la autenticación de dos factores. Ten preparada en tu teléfono una aplicación como Google Authenticator o Microsoft Authenticator.' : '';
  const footer = `${passwordInvite ? 'Este enlace es personal: no lo compartas. ' : ''}Si no esperabas esta invitación, puedes ignorar este correo; no es necesario que hagas nada.`;
  const text = [
    'Te damos la bienvenida', '', intro, '', `Dirección del panel: ${panel}`, `Tu correo de acceso: ${email}`, '',
    ...(passwordInvite ? [`Usa el siguiente enlace personal para configurar el acceso a tu cuenta. Es válido por ${duration} y solo puede utilizarse una vez.`, link, ''] : []),
    ...(ssoLine ? [ssoLine, ''] : []), ...(totpLine ? [totpLine, ''] : []),
    ...(passwordInvite ? [] : [`Abrir el panel: ${panel}`, '']), footer,
  ].join('\n');
  return { subject: `Tu acceso a ${brand}`, text, html: `<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light">
  <title>Tu acceso a ${esc(brand)}</title>
</head>
<body style="margin:0;padding:0;background-color:#eef2f6;font-family:Arial,Helvetica,sans-serif;color:${side};-webkit-text-size-adjust:100%;">
  <div style="display:none;font-size:1px;line-height:1px;color:#eef2f6;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;">${esc(preheader)}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;background-color:#eef2f6;">
    <tr>
      <td align="center" style="padding:32px 12px;">
        <!--[if mso]><table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;border:1px solid #d9e0e8;border-radius:12px;background-color:#ffffff;">
          <tr>
            <td style="padding:25px 28px;background-color:${side};border-radius:11px 11px 0 0;">
              <p style="margin:0;color:#ffffff;font-size:19px;line-height:26px;font-weight:700;">${esc(brand)}</p>
              <p style="margin:5px 0 0;color:#c3cedc;font-size:13px;line-height:20px;">Tus servidores, en un solo lugar.</p>
            </td>
          </tr>
          <tr>
            <td style="padding:30px 28px 28px;">
              <h1 style="margin:0 0 16px;color:${side};font-size:25px;line-height:32px;font-weight:700;">Te damos la bienvenida</h1>
              <p style="margin:0 0 22px;font-size:15px;line-height:24px;">Ya tienes acceso a <strong>${esc(brand)}</strong>${isAdmin ? ' como administrador' : ''}, donde podrás consultar y administrar tus servidores.</p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;background-color:#f4f6fa;border:1px solid #e3e8ef;border-radius:8px;">
                <tr>
                  <td style="padding:18px 20px;">
                    <p style="margin:0 0 4px;font-size:12px;line-height:18px;font-weight:700;color:#596779;">DIRECCIÓN DEL PANEL</p>
                    <p style="margin:0 0 14px;font-size:15px;line-height:23px;"><a href="${esc(panel)}" style="color:#3451d1;text-decoration:underline;">${esc(panel)}</a></p>
                    <p style="margin:0 0 4px;font-size:12px;line-height:18px;font-weight:700;color:#596779;">TU CORREO DE ACCESO</p>
                    <p style="margin:0;font-size:15px;line-height:23px;color:${side};overflow-wrap:anywhere;">${esc(email)}</p>
                  </td>
                </tr>
              </table>
              ${passwordInvite ? `<h2 style="margin:25px 0 10px;font-size:18px;line-height:25px;color:${side};">Comienza creando tu contraseña</h2>
              <p style="margin:0 0 21px;font-size:15px;line-height:24px;">Usa el siguiente enlace personal para configurar el acceso a tu cuenta. Es válido por <strong>${esc(duration)}</strong> y solo puede utilizarse <strong>una vez</strong>.</p>` : ''}
              ${ssoLine ? `<p style="margin:22px 0;font-size:15px;line-height:24px;">${esc(ssoLine)}</p>` : ''}
              ${totpLine ? `<p style="margin:22px 0;font-size:15px;line-height:24px;">${esc(totpLine)}</p>` : ''}
              <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td align="center" bgcolor="${accent}" style="background-color:${accent};border-radius:7px;mso-padding-alt:15px 24px;">
                    <a href="${esc(buttonUrl)}" style="display:inline-block;padding:15px 24px;border:1px solid ${accent};border-radius:7px;font-size:15px;line-height:20px;font-weight:700;text-decoration:none;color:#ffffff;">${esc(buttonLabel)}</a>
                  </td>
                </tr>
              </table>
              <p style="margin:24px 0 8px;font-size:13px;line-height:21px;color:#596779;">Si el botón no funciona, copia y pega esta dirección en tu navegador:</p>
              <p style="margin:0;font-size:12px;line-height:20px;word-break:break-all;overflow-wrap:anywhere;"><a href="${esc(buttonUrl)}" style="color:#3451d1;text-decoration:underline;">${esc(buttonUrl)}</a></p>
              <p style="margin:24px 0 0;padding-top:20px;border-top:1px solid #e3e8ef;font-size:13px;line-height:21px;color:#596779;">${esc(footer)}</p>
            </td>
          </tr>
          <tr>
            <td style="padding:17px 28px;border-top:1px solid #e3e8ef;">
              <p style="margin:0;font-size:12px;line-height:19px;color:#596779;">${esc(brand)}</p>
            </td>
          </tr>
        </table>
        <!--[if mso]></td></tr></table><![endif]-->
      </td>
    </tr>
  </table>
</body>
</html>
` };
}
