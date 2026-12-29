const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => ESCAPES[c]!);

/** `body` must already be escaped. */
export function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title><style>
:root{color-scheme:light dark}body{font:16px/1.55 system-ui,sans-serif;max-width:30rem;margin:12vh auto;padding:0 1.25rem}
h1{font-size:1.5rem;line-height:1.25}label{display:block;margin:1.25rem 0 .35rem;font-weight:600}
input{font:inherit;width:100%;box-sizing:border-box;padding:.7rem;border:1px solid #888;border-radius:.5rem}
input.code{font-family:ui-monospace,monospace;font-size:1.3rem;letter-spacing:.12em;text-transform:uppercase}
button{font:inherit;font-weight:600;margin-top:1rem;padding:.7rem 1.2rem;border:0;border-radius:.5rem;background:#1a5fd0;color:#fff;cursor:pointer}
:focus-visible{outline:3px solid #6aa2ff;outline-offset:2px}.error{color:#c22}@media(prefers-color-scheme:dark){.error{color:#ff8a8a}}
code{overflow-wrap:anywhere}</style></head><body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`;
}

export function linkPage(o: { requestId: string; appName: string; bot: string; chatApp: string; botUrl: string; client: string; returnTo: string; error?: string }): string {
  const bot = escapeHtml(o.bot);
  return page(`Connect ${o.appName}`, `
<p><strong>${escapeHtml(o.client)}</strong> (returning to ${escapeHtml(o.returnTo)}) wants to read, tag and delete the posts you've sent to @${bot}.</p>
<p>On ${escapeHtml(o.chatApp)}, send <strong>connect</strong> to <a href="${escapeHtml(o.botUrl)}" target="_blank" rel="noopener">@${bot}</a>. It replies with a code.</p>
${o.error ? `<p class="error" role="alert">${escapeHtml(o.error)}</p>` : ''}
<form method="post" action="/link"><input type="hidden" name="request" value="${escapeHtml(o.requestId)}">
<label for="code">Code from @${bot}</label>
<input class="code" id="code" name="code" required autofocus autocomplete="one-time-code" maxlength="12" placeholder="ABCD-EFGH">
<button>Connect</button></form>`);
}
