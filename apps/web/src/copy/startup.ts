import type { DocsReconciliationAction, DocsReconciliationReason } from '@isagi/shared/contracts';

// User-facing prose for the startup gate: the boot surface's status lines, the
// blocker states, and harness onboarding. Voice stays plain and dry; the light
// self-aware asides are allowed here because these are user-fixable startup edges,
// but every action label and diagnostic stays serious.
//
// The boot surface renders loading states as a single mono status line under the
// progress track — no titles or bodies — so those entries carry only `status` and
// the whisper `aside`. Blocker titles carry their own weight; the old eyebrows are
// gone.

export const startupCopy = {
  connecting: {
    status: 'Reaching the runtime…',
    aside: '// gathering the facts before opening the door',
  },
  environmentPending: {
    status: 'Checking your environment…',
    aside: '// asking your shell, not guessing',
  },
  opening: {
    status: 'Opening your workspace…',
  },
  runtimeUnreachable: {
    title: 'Runtime unreachable.',
    body: 'Isagi could not reach its runtime to check your environment. Make sure the runtime is running, then try again.',
    retry: 'Try again',
    retrying: 'Reconnecting…',
  },
  configInvalid: {
    title: 'Your harness config is invalid.',
    body: "The harnesses section of Isagi's global config.yaml didn't parse. Fix it and restart Isagi — the runtime reads this once, at startup.",
    diagnosticLabel: 'config.yaml',
    quit: 'Quit Isagi',
  },
  // The sign-in view reads like a terminal session, so its strings stay lowercase on purpose.
  // The `auth_login_failed` line comes from errors.ts; other failures print `error · ` and the
  // runtime-error summary, except a transport failure, which has its own line here.
  signIn: {
    command: 'isagi login',
    usernamePrompt: 'username:',
    passwordPrompt: 'password:',
    usernameLabel: 'Username',
    passwordLabel: 'Password',
    submit: 'sign in',
    checking: '# checking…',
    slow: '# taking a beat after the last miss…',
    success: 'ok · reloading…',
    errorPrefix: 'error',
    unreachable: 'runtime unreachable. is it still running?',
    whisper: "// it's a lock, not a vault",
  },
  // Shown instead of the sign-in view when the sign-in lapsed while the workbench was open.
  sessionExpired: {
    title: 'Your sign-in expired.',
    body: "The runtime is still here, but it no longer accepts this browser's sign-in. Sign in again to get back to your workbench.",
    signIn: 'Sign in',
  },
} as const;

// Onboarding renders as "the boot manifest": mono config-file lines under the
// boot mark and track. Manifest-land strings (docs label, comments, stamps,
// notes) stay lowercase like the config they represent; titles, bodies, and
// buttons keep sentence case. Comment strings render behind a leading `#` added
// by the component. Onboarding is a humour-allowed surface, so the docs
// comments get one dry aside; buttons and results stay serious.
export const onboardingCopy = {
  title: 'Choose your coding agents.',
  body: 'Isagi launches agents through these harnesses. Turn on the ones you want — you can change this later.',
  detected: 'detected',
  notDetected: 'not detected',
  // The runtime knows the harness but this version of Isagi does not ship it.
  unavailable: 'not in this version',
  keyboardWhisper: '// ↑↓ move · space toggles · enter saves',
  docs: {
    label: 'install isagi-docs skill',
    comments: [
      'teaches your agents to configure isagi and author workflows.',
      'loads itself only for isagi-specific work.',
    ],
  },
  save: 'Save and continue',
  saving: 'Setting things up…',
  emptyNote: 'no agents selected — you can open the workspace and turn some on later.',
  // Results are a failure-only surface: a fully successful save continues the
  // boot straight into the workspace, so there is no success title.
  results: {
    partialTitle: 'Setup finished with issues.',
    failedTitle: "Setup couldn't finish.",
    body: 'What happened for each agent:',
    continue: 'Open workspace',
    retry: 'Retry',
    retrying: 'Retrying…',
    superseded: 'your configuration changed while this was saving — showing the current result.',
  },
} as const;

// Per-harness Docs reconciliation outcome, keyed by the runtime's action and, for
// the non-success cases, its reason. Actions are manifest stamps (lowercase);
// reasons render as `#` comments under their line.
export const docsResultCopy = {
  action: {
    installed: 'installed',
    replaced: 'replaced',
    unchanged: 'up to date',
    untouched: 'not installed',
    failed: 'failed',
  } satisfies Record<DocsReconciliationAction, string>,
  reason: {
    not_requested: 'docs were not requested for this agent.',
    environment_capture_failed: "isagi couldn't read your shell environment.",
    target_resolution_failed: "isagi couldn't resolve where this agent keeps skills.",
    transaction_evidence: 'a previous install left files behind — remove them and retry.',
    publication_failed: "isagi couldn't write the docs files.",
    rollback_failed: 'a failed install could not be rolled back cleanly.',
  } satisfies Record<DocsReconciliationReason, string>,
} as const;
