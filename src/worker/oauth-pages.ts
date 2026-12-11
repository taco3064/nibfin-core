// The two HTML pages a browser sees while an MCP client signs in: the consent page,
// shown before GitHub is asked anything, and an error page. Neither runs a script or
// may be framed, which would let another site have the user click "Allow" unseen.
import { type Client, isLoopback } from "./oauth-client.ts";

const escapes: Record<string, string> = {
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
};

const escape = (text: string) => text.replace(/[&<>"']/g, (char) => escapes[char]);

function page(
  status: number,
  title: string,
  body: string,
  formAction: string,
  headers: Record<string, string> = {},
): Response {
  const html = `<!doctype html><html lang="en"><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${title}</title><body><h1>${title}</h1>${body}</body></html>`;
  const policy = `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; ` +
    `form-action ${formAction}`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": policy,
      "x-frame-options": "DENY",
      ...headers,
    },
  });
}

export function errorPage(
  status: number,
  message: string,
  headers: Record<string, string> = {},
): Response {
  const body = `<p>${escape(message)}</p>`;
  return page(status, "Nibfin sign-in failed", body, "'none'", headers);
}

/**
 * Asks the user to let `client` act for them. The form's answer redirects to GitHub,
 * which may redirect on to the client at once, and browsers hold every such redirect to
 * `form-action`; a policy cannot name an IPv6 host, so that one is allowed by scheme.
 */
export function consentPage(
  client: Client,
  redirectUri: string,
  sealed: string,
): Response {
  const redirect = new URL(redirectUri);
  const target = redirect.hostname === "[::1]" ? "http:" : redirect.origin;
  const warning = isLoopback(redirect)
    ? "<p><strong>Warning:</strong> access goes to a program on this computer. Allow " +
      "it only if you just started this sign-in yourself.</p>"
    : "";
  const body =
    `<p><strong>${escape(client.name || "An unnamed client")}</strong> asks to use ` +
    "Nibfin with your GitHub account.</p>" +
    `<p>It will be sent back to <strong>${escape(redirect.host)}</strong> ` +
    `(${escape(redirectUri)}).</p>${warning}` +
    `<form method="post" action="/oauth/authorize">` +
    `<input type="hidden" name="request" value="${sealed}">` +
    `<button type="submit">Allow and continue with GitHub</button></form>`;
  const actions = `'self' https://github.com ${target}`;
  return page(200, "Connect to Nibfin", body, actions);
}
