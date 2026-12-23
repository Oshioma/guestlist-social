import type { Page } from "playwright";

export type BlockerKind = "captcha" | "auth" | "permission" | "unreadable";

export class StopError extends Error {
  constructor(
    public kind: BlockerKind | "ui" | "timeout" | "stopped" | "uncertain",
    message: string,
  ) {
    super(message);
  }
}

const CAPTCHA_TEXT = /captcha|verify (that )?you are (a )?human|are you a robot|security check required|i'?m not a robot/i;
const CAPTCHA_FRAME = /recaptcha|hcaptcha|turnstile|captcha|challenges\.cloudflare/i;
const AUTH_TEXT = /session (has )?expired|login (has )?expired|your session is no longer valid|please log ?in again|token (is )?invalid|security token.*(missing|invalid)/i;
const PERMISSION_TEXT = /permission denied|access denied|not authori[sz]ed|you do not have (the )?(permission|privilege|access)|forbidden|feature is disabled|not enabled for your account/i;

/**
 * Look at the visible page for anything that means "stop now":
 * a CAPTCHA, an expired login (a visible password field or expiry message), or a permission error.
 * Only checks presence; never reads the value of any field.
 */
export async function detectBlocker(page: Page): Promise<{ kind: BlockerKind; detail: string } | null> {
  for (const f of page.frames()) {
    if (CAPTCHA_FRAME.test(f.url())) return { kind: "captcha", detail: "A CAPTCHA challenge appeared." };
  }
  let text = "";
  let passwordVisible = false;
  // Plain-string script: immune to bundler helpers being injected into the page.
  const PROBE = `(() => {
    const isVisible = function (el) {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
    };
    const pw = Array.prototype.some.call(document.querySelectorAll('input[type="password"]'), isVisible);
    return { text: ((document.body && document.body.innerText) || "").slice(0, 20000), pw: pw };
  })()`;
  let info: { text: string; pw: boolean } | null = null;
  for (let attempt = 0; attempt < 3 && !info; attempt++) {
    try {
      info = (await page.evaluate(PROBE)) as { text: string; pw: boolean };
    } catch {
      await page.waitForTimeout(500).catch(() => {}); // mid-navigation: try again
    }
  }
  if (!info) return { kind: "unreadable", detail: "Could not read the page to check for a login form, CAPTCHA or permission error, so stopping to be safe." };
  text = info.text;
  passwordVisible = info.pw;
  if (CAPTCHA_TEXT.test(text)) return { kind: "captcha", detail: "The page is asking for a CAPTCHA / human check." };
  if (passwordVisible) return { kind: "auth", detail: "A login form is showing — the WHM/cPanel session has expired or logged out." };
  if (AUTH_TEXT.test(text)) return { kind: "auth", detail: "The page says the session has expired." };
  if (PERMISSION_TEXT.test(text)) return { kind: "permission", detail: "The page reports that permission was denied." };
  return null;
}

export async function guard(page: Page): Promise<void> {
  const b = await detectBlocker(page);
  if (b) throw new StopError(b.kind, b.detail);
}
