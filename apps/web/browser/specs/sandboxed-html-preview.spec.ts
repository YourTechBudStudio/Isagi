import { expect, test } from '@playwright/test';

/**
 * Whether the workflow inspector's sandboxed `srcdoc` preview of captured HTML (`WorkflowContentViewer`) survives the
 * content security policy every Isagi window runs under: the runtime's `webUiContentSecurityPolicy`, which the browser
 * and the desktop share.
 *
 * The question is a property of the browser engine, not of Isagi's code: does Chromium match an
 * `about:srcdoc` frame against `frame-src`, or does it treat it as a local scheme that inherits the
 * embedder's policy? That is answerable here, in the same engine Electron ships, and answering it
 * here rather than by asking a person to watch a console is strictly better — it becomes a
 * regression test instead of an observation somebody made once.
 *
 * **This spec does not import the runtime policy.** The web package keeps the runtime out, so the link
 * is made from the other side: `apps/runtime/src/web-ui/policy.test.ts` pins the exact policy this spec
 * reproduces, and names this file. If the shipped policy ever changes, that test fails and points here.
 *
 * The `sandbox` attribute — not this policy — is the control that matters. Nothing may weaken it to
 * make a preview work.
 */

/** Exactly `webUiContentSecurityPolicy` in `apps/runtime/src/web-ui/policy.ts`. */
const runtimePolicy = [
  "default-src 'self'",
  "frame-src 'self' blob:",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "font-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

const host = `<!doctype html>
<html><body>
<script>
  window.cspViolations = [];
  document.addEventListener('securitypolicyviolation', (event) => {
    window.cspViolations.push(event.violatedDirective);
  });
</script>
<iframe id="preview" sandbox="" referrerpolicy="no-referrer"
  srcdoc="&lt;p id=&quot;kept&quot;&gt;captured html&lt;/p&gt;&lt;script&gt;parent.sandboxEscaped = true;&lt;/script&gt;"></iframe>
</body></html>`;

test('a sandboxed srcdoc preview loads under the runtime content security policy', async ({
  page,
}) => {
  await page.route('**/csp-probe', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html',
      headers: { 'Content-Security-Policy': runtimePolicy },
      body: host,
    }),
  );
  await page.goto('http://127.0.0.1:1/csp-probe');

  // The frame loads. `about:srcdoc` is a local scheme that inherits the embedder's policy and is
  // never matched against `frame-src`, so the loopback-only directive does not reach it.
  await expect(page.frameLocator('#preview').locator('#kept')).toHaveText('captured html');

  const violations = await page.evaluate(() => [
    ...((window as never as Record<string, string[]>).cspViolations ?? []),
  ]);
  expect(violations).toEqual([]);

  // And the sandbox is doing its job: the script inside the document did not run, so the preview
  // cannot reach the host page even though the policy let the frame exist.
  const escaped = await page.evaluate(
    () => (window as never as Record<string, unknown>).sandboxEscaped ?? false,
  );
  expect(escaped).toBe(false);
});
