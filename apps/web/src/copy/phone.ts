/** Labels for the phone shell's own chrome. */
export const phoneShellCopy = {
  openSidebar: 'Open sidebar',
  openSidebarWaiting: 'Open sidebar, something is waiting on you',
  sidebar: 'Projects',
  close: 'Close',
  back: 'Back',
  palette: 'Search and run commands',
  paneActions: 'Pane actions',
  actionsFor: (name: string) => `Actions for ${name}`,
  /** The title button: what is on screen, where it sits among its siblings, and what a tap does. */
  switchPane: (name: string, position: number, count: number) =>
    count > 1 ? `${name}, pane ${position} of ${count}. Switch pane` : `${name}. Show panes`,
  panePosition: (position: number, count: number) => `${position}/${count}`,
  commands: 'Commands',
  quotas: 'Quotas',
  quotasEmpty: 'No account quotas to show.',
  paneKind: {
    chat: 'Chat',
    fluidcast: 'Fluidcast',
    terminal: 'Terminal',
    editor: 'Editor',
    browser: 'Browser',
    empty: 'Empty',
  },
} as const;

/** The floating panels over a terminal. Keys name themselves; these are the spoken labels. */
export const terminalTouchCopy = {
  keys: 'Terminal keys',
  messageBox: 'Write a message',
  messageField: 'Message',
  messageAgent: (agent: string) => `Message ${agent}`,
  messageShell: 'Write a command',
  send: 'Send',
  enter: 'Enter',
  copy: 'Copy',
  joystick: 'Arrow keys. Press the middle for Enter.',
  key: {
    escape: 'Escape',
    interrupt: 'Control C',
    tab: 'Tab',
    shiftTab: 'Shift Tab',
    ctrl: 'Control, for the next key',
    slash: 'Slash',
    pipe: 'Pipe',
    tilde: 'Tilde',
    dash: 'Dash',
    home: 'Home',
    end: 'End',
  },
} as const;
