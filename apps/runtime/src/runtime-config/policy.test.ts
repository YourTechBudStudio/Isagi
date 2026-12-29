import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join, normalize, resolve } from 'node:path';
import test from 'node:test';

import { Redacted, Schema } from 'effect';

import {
  appearanceSettingsDefaults,
  chatSettingsDefaults,
  clientSettingsOutputSchema,
  terminalSettingsBounds,
  terminalSettingsDefaults,
} from '@isagi/shared/contracts';

import {
  defaultRuntimeConfig,
  disabledHarnessPolicy,
  parseRuntimeConfig,
  parseRuntimeConfigWithWarnings,
  RuntimeConfigIssues,
} from './policy.js';

test('harness policy distinguishes missing onboarding from an explicitly empty policy', () => {
  const missing = parseRuntimeConfig({ pty: { backend: 'node-pty' } }).harnesses;
  const empty = parseRuntimeConfig({ harnesses: {} }).harnesses;
  assert.equal(missing.status, 'missing');
  assert.equal(missing.onboardingComplete, false);
  assert.equal(empty.status, 'valid');
  assert.equal(empty.onboardingComplete, false);
  assert.notEqual(missing.revision, empty.revision);
  assert.deepEqual(empty.policy, disabledHarnessPolicy);
});

test('onboardingComplete is derived from explicit required fields and ignores legacy onboardingComplete', () => {
  // Missing appearance.theme
  assert.equal(
    parseRuntimeConfig({
      harnesses: { claude: { enabled: true, interface: 'gui' } },
    }).harnesses.onboardingComplete,
    false,
  );
  // Empty harnesses even with appearance.theme
  assert.equal(
    parseRuntimeConfig({
      appearance: { theme: 'dark' },
      harnesses: {},
    }).harnesses.onboardingComplete,
    false,
  );
  // Upgraded pre-#110 config lacking appearance.theme and interface
  assert.equal(
    parseRuntimeConfig({
      harnesses: { claude: { enabled: true, installIsagiDocs: true } },
    }).harnesses.onboardingComplete,
    false,
  );
  // Enabled harness missing explicit interface fails even when another harness sets interface
  assert.equal(
    parseRuntimeConfig({
      appearance: { theme: 'dark' },
      harnesses: {
        claude: { enabled: true, interface: 'gui' },
        codex: { enabled: true },
      },
    }).harnesses.onboardingComplete,
    false,
  );
  // Invalid interface on enabled harness falls back to terminal but does not count as explicit valid
  assert.equal(
    parseRuntimeConfig({
      appearance: { theme: 'dark' },
      harnesses: { claude: { enabled: true, interface: 'bogus' } },
    }).harnesses.onboardingComplete,
    false,
  );
  // Minimal valid hand-edited config completes onboarding
  assert.equal(
    parseRuntimeConfig({
      appearance: { theme: 'dark' },
      harnesses: {
        claude: { enabled: true, interface: 'gui' },
        codex: { enabled: false },
      },
    }).harnesses.onboardingComplete,
    true,
  );
  // Full onboarding config completes onboarding
  assert.equal(
    parseRuntimeConfig({
      appearance: { theme: 'light' },
      harnesses: {
        antigravity: { enabled: false, installIsagiDocs: false, interface: 'gui' },
        claude: { enabled: true, installIsagiDocs: true, interface: 'gui' },
        codex: { enabled: false, installIsagiDocs: false, interface: 'gui' },
        opencode: { enabled: false, installIsagiDocs: false, interface: 'gui' },
        pi: { enabled: false, installIsagiDocs: false, interface: 'terminal' },
      },
    }).harnesses.onboardingComplete,
    true,
  );
  // Legacy onboardingComplete key is ignored in both directions without error
  assert.equal(
    parseRuntimeConfig({
      onboardingComplete: true,
      harnesses: {},
    }).harnesses.onboardingComplete,
    false,
  );
  assert.equal(
    parseRuntimeConfig({
      onboardingComplete: false,
      appearance: { theme: 'dark' },
      harnesses: { claude: { enabled: true, interface: 'terminal' } },
    }).harnesses.onboardingComplete,
    true,
  );
});
test('harness policy defaults partial fields false and ignores Docs intent for a disabled harness', () => {
  const state = parseRuntimeConfig({
    harnesses: { pi: { installIsagiDocs: true }, codex: { enabled: true } },
  }).harnesses;
  assert.deepEqual(state.policy.pi, { enabled: false, installIsagiDocs: false });
  assert.deepEqual(state.policy.codex, { enabled: true, installIsagiDocs: false });
});
test('invalid harness values fail closed without becoming onboarding defaults', () => {
  const state = parseRuntimeConfig({ harnesses: { pi: { enabled: 'yes' } } }).harnesses;
  assert.equal(state.status, 'invalid');
  assert.equal(state.onboardingComplete, false);
  assert.equal(state.diagnostic, 'invalid harness policy at pi.enabled');
});

test('workflow directories default empty and normalize absolute and current-home paths', () => {
  const absolute = resolve('/tmp', 'isagi workflows', '..', 'shared ');
  const config = parseRuntimeConfig({
    workflows: { additionalDirectories: [absolute, '~', '~/isagi workflows'] },
  });
  assert.deepEqual(config.workflows.additionalDirectories, [
    normalize(absolute),
    normalize(homedir()),
    resolve(homedir(), 'isagi workflows'),
  ]);
  assert.deepEqual(parseRuntimeConfig({}).workflows.additionalDirectories, []);
  assert.deepEqual(
    parseRuntimeConfig({ workflows: { additionalDirectories: [] } }).workflows
      .additionalDirectories,
    [],
  );
});

test('workflow directories reject malformed shapes and non-absolute path policies', () => {
  for (const workflows of [
    [],
    { additionalDirectories: 'not-an-array' },
    { additionalDirectories: [42] },
    { additionalDirectories: [''] },
    { additionalDirectories: ['   '] },
    { additionalDirectories: ['relative/path'] },
    { additionalDirectories: ['~otheruser/workflows'] },
  ]) {
    assert.throws(() => parseRuntimeConfig({ workflows }));
  }
});

test('workflow directory normalization preserves duplicates for ordered source deduplication', () => {
  const root = resolve('/tmp', 'workflow-source');
  const config = parseRuntimeConfig({
    workflows: { additionalDirectories: [join(root, 'nested', '..'), root] },
  });
  assert.deepEqual(config.workflows.additionalDirectories, [root, root]);
});

test('terminal settings normalize missing, empty, partial, and unknown-property input', () => {
  assert.deepEqual(defaultRuntimeConfig.terminal, terminalSettingsDefaults);
  assert.deepEqual(parseRuntimeConfig({}).terminal, terminalSettingsDefaults);
  assert.deepEqual(parseRuntimeConfig({ terminal: {} }).terminal, terminalSettingsDefaults);
  assert.deepEqual(
    parseRuntimeConfig({ terminal: { cache: {} } }).terminal,
    terminalSettingsDefaults,
  );
  assert.deepEqual(
    parseRuntimeConfig({
      terminal: {
        scrollbackLines: 12_000,
        cache: { maxHiddenSessions: 9, unknown: 'ignored' },
        unknown: 'ignored',
      },
    }).terminal,
    {
      scrollbackLines: 12_000,
      cache: {
        idleTtlMinutes: 180,
        maxHiddenSessions: 9,
        maxEstimatedBufferMiB: 64,
      },
    },
  );
});

test('terminal settings accept defaults, zero, and inclusive upper bounds', () => {
  const cases = [
    ['scrollbackLines', terminalSettingsDefaults.scrollbackLines, { scrollbackLines: 5_000 }],
    ['scrollbackLines zero', 0, { scrollbackLines: 0 }],
    [
      'scrollbackLines upper bound',
      terminalSettingsBounds.scrollbackLines.maximum,
      { scrollbackLines: terminalSettingsBounds.scrollbackLines.maximum },
    ],
    ['idleTtlMinutes zero', 0, { cache: { idleTtlMinutes: 0 } }],
    [
      'idleTtlMinutes upper bound',
      terminalSettingsBounds.cache.idleTtlMinutes.maximum,
      { cache: { idleTtlMinutes: terminalSettingsBounds.cache.idleTtlMinutes.maximum } },
    ],
    ['maxHiddenSessions zero', 0, { cache: { maxHiddenSessions: 0 } }],
    [
      'maxHiddenSessions upper bound',
      terminalSettingsBounds.cache.maxHiddenSessions.maximum,
      { cache: { maxHiddenSessions: terminalSettingsBounds.cache.maxHiddenSessions.maximum } },
    ],
    ['maxEstimatedBufferMiB zero', 0, { cache: { maxEstimatedBufferMiB: 0 } }],
    [
      'maxEstimatedBufferMiB upper bound',
      terminalSettingsBounds.cache.maxEstimatedBufferMiB.maximum,
      {
        cache: {
          maxEstimatedBufferMiB: terminalSettingsBounds.cache.maxEstimatedBufferMiB.maximum,
        },
      },
    ],
  ] as const;

  for (const [label, expected, terminal] of cases) {
    const parsed = parseRuntimeConfig({ terminal }).terminal;
    const actual =
      'scrollbackLines' in terminal
        ? parsed.scrollbackLines
        : parsed.cache[Object.keys(terminal.cache)[0] as keyof typeof parsed.cache];
    assert.equal(actual, expected, label);
  }
});

test('terminal settings reject malformed values at the user-input boundary', () => {
  const invalidCases = [
    null,
    [],
    { scrollbackLines: null },
    { scrollbackLines: -1 },
    { scrollbackLines: 100_001 },
    { scrollbackLines: 1.5 },
    { scrollbackLines: '5000' },
    { cache: null },
    { cache: { idleTtlMinutes: -1 } },
    { cache: { idleTtlMinutes: 10_081 } },
    { cache: { idleTtlMinutes: 1.5 } },
    { cache: { idleTtlMinutes: '180' } },
    { cache: { maxHiddenSessions: -1 } },
    { cache: { maxHiddenSessions: 33 } },
    { cache: { maxHiddenSessions: 1.5 } },
    { cache: { maxHiddenSessions: '4' } },
    { cache: { maxEstimatedBufferMiB: -1 } },
    { cache: { maxEstimatedBufferMiB: 2_049 } },
    { cache: { maxEstimatedBufferMiB: 1.5 } },
    { cache: { maxEstimatedBufferMiB: '64' } },
  ];
  for (const terminal of invalidCases) {
    assert.throws(() => parseRuntimeConfig({ terminal }), JSON.stringify(terminal));
  }
});

test('client settings wire schema requires normalized fields and enforces canonical bounds', () => {
  const decode = Schema.decodeUnknownSync(clientSettingsOutputSchema);
  assert.deepEqual(
    decode({
      terminal: terminalSettingsDefaults,
      appearance: appearanceSettingsDefaults,
      chat: chatSettingsDefaults,
    }),
    {
      terminal: terminalSettingsDefaults,
      appearance: appearanceSettingsDefaults,
      chat: chatSettingsDefaults,
    },
  );
  assert.throws(() =>
    decode({
      terminal: {},
      appearance: appearanceSettingsDefaults,
      chat: chatSettingsDefaults,
    }),
  );
  assert.throws(() => decode({ terminal: terminalSettingsDefaults }));
  assert.throws(() =>
    decode({
      terminal: terminalSettingsDefaults,
      appearance: {},
      chat: chatSettingsDefaults,
    }),
  );
  assert.throws(() =>
    decode({ terminal: terminalSettingsDefaults, appearance: appearanceSettingsDefaults }),
  );
  assert.throws(() =>
    decode({
      terminal: terminalSettingsDefaults,
      appearance: appearanceSettingsDefaults,
      chat: {},
    }),
  );
  const cases = [
    {
      key: 'scrollbackLines',
      maximum: terminalSettingsBounds.scrollbackLines.maximum,
      withValue: (value: unknown) => ({
        ...terminalSettingsDefaults,
        scrollbackLines: value,
      }),
    },
    {
      key: 'idleTtlMinutes',
      maximum: terminalSettingsBounds.cache.idleTtlMinutes.maximum,
      withValue: (value: unknown) => ({
        ...terminalSettingsDefaults,
        cache: { ...terminalSettingsDefaults.cache, idleTtlMinutes: value },
      }),
    },
    {
      key: 'maxHiddenSessions',
      maximum: terminalSettingsBounds.cache.maxHiddenSessions.maximum,
      withValue: (value: unknown) => ({
        ...terminalSettingsDefaults,
        cache: { ...terminalSettingsDefaults.cache, maxHiddenSessions: value },
      }),
    },
    {
      key: 'maxEstimatedBufferMiB',
      maximum: terminalSettingsBounds.cache.maxEstimatedBufferMiB.maximum,
      withValue: (value: unknown) => ({
        ...terminalSettingsDefaults,
        cache: { ...terminalSettingsDefaults.cache, maxEstimatedBufferMiB: value },
      }),
    },
  ];
  for (const entry of cases) {
    assert.doesNotThrow(
      () =>
        decode({
          terminal: entry.withValue(0),
          appearance: appearanceSettingsDefaults,
          chat: chatSettingsDefaults,
        }),
      `${entry.key} zero`,
    );
    assert.doesNotThrow(
      () =>
        decode({
          terminal: entry.withValue(entry.maximum),
          appearance: appearanceSettingsDefaults,
          chat: chatSettingsDefaults,
        }),
      `${entry.key} upper bound`,
    );
    for (const invalid of [-1, entry.maximum + 1, 1.5, '1', null]) {
      assert.throws(
        () =>
          decode({
            terminal: entry.withValue(invalid),
            appearance: appearanceSettingsDefaults,
            chat: chatSettingsDefaults,
          }),
        `${entry.key} accepted ${JSON.stringify(invalid)}`,
      );
    }
  }
});

test('appearance theme defaults to light and accepts only dark or light', () => {
  assert.deepEqual(defaultRuntimeConfig.appearance, { theme: 'light' });
  assert.deepEqual(parseRuntimeConfig({}).appearance, { theme: 'light' });
  assert.deepEqual(parseRuntimeConfig({ appearance: {} }).appearance, { theme: 'light' });
  assert.deepEqual(parseRuntimeConfig({ appearance: { theme: 'light' } }).appearance, {
    theme: 'light',
  });
  assert.deepEqual(parseRuntimeConfig({ appearance: { theme: 'dark' } }).appearance, {
    theme: 'dark',
  });
  for (const appearance of [null, 'light', { theme: 'Light' }, { theme: 'system' }, { theme: 1 }]) {
    assert.throws(
      () => parseRuntimeConfig({ appearance }),
      (error: unknown) =>
        error instanceof RuntimeConfigIssues &&
        error.issuePaths.every((path) => path.startsWith('appearance')),
      JSON.stringify(appearance),
    );
  }
});

test('modelProviders decodes each entry on its own and never throws', () => {
  assert.equal(parseRuntimeConfig({}).modelProviders.size, 0);
  const { config, warnings } = parseRuntimeConfigWithWarnings({
    modelProviders: {
      openai: { type: 'openai', apiKey: 'env.OPENAI_API_KEY' },
      'local-qwen': { type: 'openai-compatible', baseUrl: 'http://localhost:8000/v1' },
      claude: { type: 'anthropic' },
      typo: { type: 'openai-compatible', baseURL: 'http://localhost:8000/v1' },
      several: { type: 'anthropic', baseUrl: '', url: 'http://localhost' },
      'Not An ID': { type: 'openai', apiKey: 'sk-test' },
    },
  });
  const issuePaths = (id: string) => {
    const entry = config.modelProviders.get(id);
    return entry?.status === 'invalid' ? entry.issuePaths : entry?.status;
  };
  assert.equal(issuePaths('openai'), 'valid');
  assert.equal(issuePaths('local-qwen'), 'valid');
  assert.deepEqual(issuePaths('claude'), ['modelProviders.claude.apiKey']);
  assert.deepEqual(issuePaths('typo'), ['modelProviders.typo.baseURL']);
  // Every issue, and only those of the entry's own type.
  assert.deepEqual([...(issuePaths('several') ?? [])].sort(), [
    'modelProviders.several.apiKey',
    'modelProviders.several.baseUrl',
    'modelProviders.several.url',
  ]);
  assert.deepEqual(issuePaths('Not An ID'), ['modelProviders.Not An ID']);
  assert.deepEqual(
    warnings.map((warning) => warning.path).filter((path) => !path.includes('.several.')),
    ['modelProviders.claude.apiKey', 'modelProviders.typo.baseURL', 'modelProviders.Not An ID'],
  );

  // A key names an environment variable only with the lowercase prefix; parsing leaves it unresolved.
  const openai = config.modelProviders.get('openai');
  assert.ok(openai?.status === 'valid');
  assert.equal(Redacted.value(openai.provider.apiKey!), 'env.OPENAI_API_KEY');
  const withKey = (apiKey: string) =>
    parseRuntimeConfig({
      modelProviders: { openai: { type: 'openai', apiKey } },
    }).modelProviders.get('openai');
  assert.equal(withKey('ENV.NOT_A_REFERENCE')?.status, 'valid');
  for (const apiKey of ['env.', 'env.1KEY', 'env.MY-KEY', 'env.A B'])
    assert.equal(withKey(apiKey)?.status, 'invalid', apiKey);

  const notAMap = parseRuntimeConfigWithWarnings({ modelProviders: ['openai'] });
  assert.equal(notAMap.config.modelProviders.size, 0);
  assert.deepEqual(
    notAMap.warnings.map((warning) => warning.path),
    ['modelProviders'],
  );
});

const fluidcast = {
  enabled: true,
  languageModel: { provider: 'openai', model: 'gpt-test' },
  speech: { provider: 'openai', model: 'tts-test', options: { voice: 'alloy' } },
};

test('fluidcast is disabled when missing or not enabled, without validating the rest', () => {
  assert.deepEqual(parseRuntimeConfig({}).fluidcast, { status: 'disabled' });
  assert.deepEqual(defaultRuntimeConfig.fluidcast, { status: 'disabled' });
  for (const section of [{}, { enabled: false, speech: 42 }, { enabled: 'yes' }, 'nonsense']) {
    assert.deepEqual(parseRuntimeConfig({ fluidcast: section }).fluidcast, {
      status: 'disabled',
    });
  }
});

test('fluidcast is ready with its defaults applied, keeping model references as written', () => {
  const state = parseRuntimeConfig({ fluidcast }).fluidcast;
  assert.ok(state.status === 'ready');
  assert.equal(state.config.structuredOutput, false);
  assert.equal(state.config.preset.profile, 'detailed');
  assert.equal(state.config.summaryModel, undefined);
  assert.deepEqual(state.config.languageModel, fluidcast.languageModel);
  assert.deepEqual(state.config.speech, fluidcast.speech);

  const summaryModel = {
    provider: 'claude',
    model: 'claude-haiku-test',
    options: { reasoningEffort: 'low', fast: true },
  };
  const full = parseRuntimeConfig({
    fluidcast: {
      ...fluidcast,
      summaryModel,
      structuredOutput: true,
      preset: { profile: 'compact' },
    },
  }).fluidcast;
  assert.ok(full.status === 'ready');
  assert.equal(full.config.structuredOutput, true);
  assert.equal(full.config.preset.profile, 'compact');
  assert.deepEqual(full.config.summaryModel, summaryModel);
});

test('an invalid enabled fluidcast section is invalid with issue paths and never throws', () => {
  for (const [section, path] of [
    [{ ...fluidcast, speech: { provider: 'openai' } }, 'fluidcast.speech.model'],
    [
      { ...fluidcast, languageModel: { provider: 'Not An ID', model: 'gpt-test' } },
      'fluidcast.languageModel.provider',
    ],
    // Misplaced fields are never dropped.
    [
      { ...fluidcast, languageModel: { ...fluidcast.languageModel, reasoningEffort: 'low' } },
      'fluidcast.languageModel.reasoningEffort',
    ],
  ] as const) {
    assert.deepEqual(parseRuntimeConfig({ fluidcast: section }).fluidcast, {
      status: 'invalid',
      issuePaths: [path],
    });
  }
});

test('a section in the format before modelProviders is recognised, with every misplaced field listed', () => {
  const state = parseRuntimeConfig({
    fluidcast: {
      enabled: true,
      languageModel: { provider: 'openai', apiKey: 'sk-test', model: 'gpt-test' },
      speech: { model: 'tts-test', apiKey: 'sk-test', speed: 1.1 },
      preset: { voice: { name: 'alloy' } },
    },
  }).fluidcast;
  assert.ok(state.status === 'invalid');
  assert.equal(state.formerFormat, true);
  assert.deepEqual([...state.issuePaths].sort(), [
    'fluidcast.languageModel.apiKey',
    'fluidcast.preset.voice',
    'fluidcast.speech.apiKey',
    'fluidcast.speech.provider',
    'fluidcast.speech.speed',
  ]);
});

test('fluidcast history compaction resolves its threshold, and is absent unless configured', () => {
  const parse = (history: unknown) => {
    const state = parseRuntimeConfig({ fluidcast: { ...fluidcast, history } }).fluidcast;
    assert.ok(state.status === 'ready');
    return state.config.history;
  };
  assert.equal(parse(undefined), undefined);
  assert.equal(parse({}), undefined);
  assert.deepEqual(parse({ compaction: { enabled: true } }), {
    compaction: { enabled: true, aboveInputTokens: 56_000 },
  });
  assert.deepEqual(parse({ compaction: { enabled: true, aboveInputTokens: 2000 } }), {
    compaction: { enabled: true, aboveInputTokens: 2000 },
  });
  assert.deepEqual(parse({ compaction: { enabled: false } }), {
    compaction: { enabled: false, aboveInputTokens: 56_000 },
  });
  assert.deepEqual(parse({ compaction: {} }), {
    compaction: { enabled: false, aboveInputTokens: 56_000 },
  });

  for (const aboveInputTokens of [0, -1, 1.5]) {
    assert.deepEqual(
      parseRuntimeConfig({
        fluidcast: { ...fluidcast, history: { compaction: { enabled: true, aboveInputTokens } } },
      }).fluidcast,
      { status: 'invalid', issuePaths: ['fluidcast.history.compaction.aboveInputTokens'] },
      String(aboveInputTokens),
    );
  }
});

test('server settings default when absent and keep only what is configured', () => {
  const none = { allowedHosts: [], auth: { enabled: false } };
  assert.deepEqual(defaultRuntimeConfig.server, none);
  assert.deepEqual(parseRuntimeConfig({}).server, none);
  assert.deepEqual(parseRuntimeConfig({ server: {} }).server, none);
  assert.deepEqual(parseRuntimeConfig({ server: { host: '0.0.0.0' } }).server, {
    host: '0.0.0.0',
    ...none,
  });
  assert.deepEqual(parseRuntimeConfig({ server: { host: '127.0.0.1', port: 11299 } }).server, {
    host: '127.0.0.1',
    port: 11_299,
    ...none,
  });
  assert.deepEqual(parseRuntimeConfig({ server: { port: 0 } }).server, { port: 0, ...none });
  assert.deepEqual(parseRuntimeConfig({ server: { port: 65_535 } }).server, {
    port: 65_535,
    ...none,
  });
});

test('server.auth keeps its fields as written, redacted, and defaults to off', () => {
  assert.deepEqual(parseRuntimeConfig({ server: { auth: {} } }).server.auth, { enabled: false });
  const auth = parseRuntimeConfig({
    server: {
      auth: { enabled: true, username: 'ada', password: 'env.LOGIN_PASSWORD', signingSecret: 's3' },
    },
  }).server.auth;
  assert.equal(auth.enabled, true);
  assert.ok(auth.username !== undefined && Redacted.isRedacted(auth.username));
  assert.equal(auth.username === undefined ? undefined : Redacted.value(auth.username), 'ada');
  assert.equal(
    auth.password === undefined ? undefined : Redacted.value(auth.password),
    'env.LOGIN_PASSWORD',
  );
  // Disabled fields are kept but never checked for presence here; `access/` decides that only when enabled.
  assert.deepEqual(
    Object.keys(parseRuntimeConfig({ server: { auth: { password: 'x' } } }).server.auth),
    ['enabled', 'password'],
  );
});

test('a malformed server.auth field fails startup at its path', () => {
  for (const [auth, path] of [
    [{ enabled: 'yes' }, 'server.auth.enabled'],
    [{ enabled: true, password: 'env.1BAD' }, 'server.auth.password'],
    [{ signingSecret: 42 }, 'server.auth.signingSecret'],
  ] as const) {
    assert.throws(
      () => parseRuntimeConfig({ server: { auth } }),
      (error: unknown) =>
        error instanceof RuntimeConfigIssues &&
        error.issuePaths.length === 1 &&
        error.issuePaths[0] === path,
      path,
    );
  }
});

test('a legacy server.serveWebUi key still loads and is ignored', () => {
  // Removed setting: every runtime serves the web UI. Configs written before keep starting.
  for (const serveWebUi of [true, false, 'yes']) {
    assert.deepEqual(parseRuntimeConfig({ server: { serveWebUi, port: 11299 } }).server, {
      port: 11_299,
      allowedHosts: [],
      auth: { enabled: false },
    });
  }
});

test('allowed hosts accept hostnames, IPs and leading wildcards, lowercased', () => {
  assert.deepEqual(
    parseRuntimeConfig({
      server: {
        allowedHosts: ['fd7a::1', 'VM.Tail.ts.net', '*.tail.ts.net', '*', '100.64.0.1'],
      },
    }).server.allowedHosts,
    ['fd7a::1', 'vm.tail.ts.net', '*.tail.ts.net', '*', '100.64.0.1'],
  );
});

test('a malformed allowed host fails startup at its entry', () => {
  for (const entry of [
    'https://vm.ts.net',
    'vm.ts.net:443',
    '[::1]',
    'dev*.ts.net',
    'a.*.net',
    '**',
    '*.',
    '*.168.1.20',
    '',
  ]) {
    assert.throws(
      () => parseRuntimeConfig({ server: { allowedHosts: ['vm.ts.net', entry] } }),
      (error: unknown) =>
        error instanceof RuntimeConfigIssues &&
        error.issuePaths.length === 1 &&
        error.issuePaths[0] === 'server.allowedHosts.1',
      entry,
    );
  }
});

test('an invalid server setting fails startup with its issue path only', () => {
  for (const [server, path] of [
    [{ port: 70_000 }, 'server.port'],
    [{ port: -1 }, 'server.port'],
    [{ port: 80.5 }, 'server.port'],
    [{ port: '8080' }, 'server.port'],
    [{ host: '' }, 'server.host'],
  ] as const) {
    assert.throws(
      () => parseRuntimeConfig({ server }),
      (error: unknown) =>
        error instanceof RuntimeConfigIssues &&
        error.issuePaths.length === 1 &&
        error.issuePaths[0] === path &&
        !error.message.includes(JSON.stringify(Object.values(server)[0])),
      JSON.stringify(server),
    );
  }
});
