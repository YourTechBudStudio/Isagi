import type {
  DocsReconciliationAction,
  DocsReconciliationReason,
  HarnessControlPlaneEntry,
} from '@isagi/shared/contracts';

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

// The three onboarding steps (01 Experience → 02 Harnesses → 03 Skills). Onboarding
// is a humour-allowed surface, so headings and asides get a dry line; buttons,
// errors and the results panel stay serious. Inline `code` spans are split into
// prefix/code/suffix so the component owns the markup and this file owns the words.
export const onboardingCopy = {
  steps: {
    navLabel: 'Onboarding steps',
    experience: (experience: 'gui' | 'terminal') =>
      `01 Experience · ${experience === 'gui' ? 'Chat UI' : 'TUI'}`,
    harnesses: (count: number) => `02 Harnesses · ${count}`,
    skills: (count: number) => `03 Skills · ${count}`,
    back: '← Back',
  },
  experience: {
    title: 'Pick your workspace.',
    subtitlePrefix: 'Flip any pane anytime — or override per harness in ',
    subtitleCode: 'config.yaml',
    subtitleSuffix: '.',
    themeGroupLabel: 'Color theme',
    light: 'Light',
    dark: 'Dark',
    chatTitle: 'Isagi Chat UI',
    chatSubtitle: 'Unified experience · Integrated artifacts',
    tuiTitle: 'Native TUI',
    tuiSubtitle: 'Native terminal · Attention states & workflows',
    recommended: 'Recommended',
    factoryNotePrefix: "Don't worry — your ",
    factoryNoteEmphasis: 'workflows & agent factories',
    factoryNoteSuffix: ' run just fine in either.',
    continueChat: 'Continue with Chat UI →',
    continueTui: 'Continue with Native TUI →',
    whisper: 'Drag divider or press ← / → · Enter to continue',
  },
  harnesses: {
    title: "Who's in the room?",
    subtitleChat: "Detected on your machine — wired directly over each harness's SDK.",
    subtitleTui: 'Detected on your machine — launched in their native terminal UI.',
    rescan: 'Rescan',
    rescanTitle: 'Scan this machine again for newly installed harnesses',
    rescanning: 'Scanning…',
    rescanFoundOne: (name: string) => `Found ${name}`,
    rescanFoundMany: (count: number) => `Found ${count} new`,
    rescanUpToDate: 'Up to date',
    availability: {
      available: 'detected',
      missing: 'not installed',
      incompatible: 'incompatible',
      probe_failed: 'check failed',
      unavailable: 'not in this version',
      pending: 'checking…',
    } satisfies Record<HarnessControlPlaneEntry['availability'], string>,
    terminalOnly: 'terminal only',
    emptyHint: 'Pick at least one harness to continue.',
    continue: (count: number) => `Continue (${count} selected) →`,
    whisper: (count: number) =>
      count > 1 ? `1–${Math.min(count, 9)} toggle · Enter to continue` : 'Enter to continue',
  },
  skills: {
    title: 'Teach them Isagi.',
    subtitle: 'Installed globally for your enabled harnesses.',
    docsName: 'isagi-docs',
    docsDescPrefix: 'Operate worktrees, panes, workflows & factories via the ',
    docsDescCode: 'isagi',
    docsDescSuffix: ' CLI.',
    moreSoon: 'More built-in & community skills coming soon.',
    launch: 'Launch Isagi →',
    saving: 'Launching…',
    whisper: 'Space toggle · Enter to launch',
  },
  // Results are a failure-only surface: a fully successful save continues the
  // boot straight into the workspace, so there is no success title.
  results: {
    partialTitle: 'Setup finished with issues.',
    failedTitle: "Setup couldn't finish.",
    body: 'What happened for each agent:',
    continue: 'Open workspace →',
    retry: 'Retry',
    retrying: 'Retrying…',
    superseded: 'Your configuration changed while this was saving — showing the current result.',
    hint: 'Retry, or open the workspace and fix it later.',
  },
} as const;

// Per-harness Docs reconciliation outcome, keyed by the runtime's action and, for
// the non-success cases, its reason. Actions are lowercase stamps; reasons render
// as muted text under their row.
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
