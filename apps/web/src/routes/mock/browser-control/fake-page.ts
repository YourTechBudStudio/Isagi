/**
 * An invented web page (a small order list) streamed to the real `BrowserView` through its WebSocket test seam.
 * It answers clicks, so "blocked" and "working" can be felt rather than imagined.
 */
import type {
  BrowserStreamClientMessage,
  BrowserViewportState,
  SetBrowserDevicePresetInput,
} from '@isagi/shared/contracts';

export const PAGE_URL = 'http://localhost:5173/orders';

export type PageSize = 'pane' | 'desktop' | 'tall';
const AGENT_SIZES = {
  pane: null,
  desktop: { width: 1280, height: 720 },
  tall: { width: 1280, height: 2400 },
} as const;

/** The agent's pointer as fractions of the page, as the overlay will receive it. */
export interface AgentPointer {
  readonly x: number;
  readonly y: number;
  readonly click: { readonly seq: number; readonly button: 'left' | 'right' } | null;
}

const LIGHT = {
  ground: '#fbfaf7',
  bar: '#1f3d36',
  ink: '#20251f',
  soft: '#6d756b',
  line: '#e4e0d5',
  box: '#ffffff',
};
const DARK = {
  ground: '#151816',
  bar: '#0d2620',
  ink: '#eceee9',
  soft: '#98a097',
  line: '#2b302c',
  box: '#1d211e',
};

const ROWS = [
  ['#1042', 'Mara Lindqvist', '$128.00'],
  ['#1041', 'Theo Okafor', '$64.50'],
  ['#1040', 'Priya Raman', '$212.00'],
  ['#1039', 'Jonas Weber', '$18.99'],
  ['#1038', 'Ada Moreau', '$75.25'],
] as const;
const ROW_TOP = 132;
const ROW_HEIGHT = 56;

export class FakePage {
  private socket: FakeSocket | null = null;
  private paneSize = { width: 960, height: 600 };
  private device: BrowserViewportState | null = null;
  private readonly packed = new Set<number>([1]);
  private readonly canvas = document.createElement('canvas');
  private loading = false;
  private agentCount = 0;
  private agentSize: { readonly width: number; readonly height: number } | null = null;
  private colors = LIGHT;

  readonly resolveUrl = () => Promise.resolve('ws://mock');
  readonly connect = (): WebSocket => {
    const socket = new FakeSocket((message) => this.receive(message));
    this.socket = socket;
    setTimeout(() => {
      socket.open();
      this.push();
    }, 30);
    return socket as unknown as WebSocket;
  };

  readonly setDevice = (input: SetBrowserDevicePresetInput): Promise<void> => {
    this.device =
      input.presetId === 'responsive' || input.width === null || input.height === null
        ? null
        : {
            presetId: input.presetId,
            orientation: input.orientation,
            width: input.width,
            height: input.height,
            deviceScaleFactor: 2,
            mobile: true,
          };
    this.push();
    return Promise.resolve();
  };

  readonly reload = () => {
    this.loading = true;
    this.push();
    setTimeout(() => {
      this.loading = false;
      this.push();
    }, 700);
  };

  readonly setAgentSize = (size: PageSize) => {
    this.agentSize = AGENT_SIZES[size];
    this.push();
  };

  readonly setDark = (dark: boolean) => {
    this.colors = dark ? DARK : LIGHT;
    this.push();
  };

  /**
   * One step of agent work: usually ticks an order, every third time right-clicks one. As with real drivers, the move
   * and the click arrive together; there is no travel in between.
   */
  readonly agentStep = (report: (pointer: AgentPointer) => void) => {
    const step = this.agentCount++;
    const row = (step * 2) % ROWS.length;
    const right = step % 3 === 2;
    const { width, height } = this.viewport();
    report({
      x: (right ? width - 60 : 33) / width,
      y: (ROW_TOP + row * ROW_HEIGHT + 28) / height,
      click: { seq: step, button: right ? 'right' : 'left' },
    });
    if (!right) this.toggle(row);
  };

  private toggle(row: number) {
    if (this.packed.has(row)) this.packed.delete(row);
    else this.packed.add(row);
    this.push();
  }

  private receive(message: BrowserStreamClientMessage) {
    if (message.type === 'resize') {
      this.paneSize = { width: message.width, height: message.height };
      if (!this.device) this.push();
    } else if (message.type === 'mouse' && message.action === 'down') {
      const row = Math.floor((message.y - ROW_TOP) / ROW_HEIGHT);
      if (row >= 0 && row < ROWS.length) this.toggle(row);
    }
  }

  private viewport(): BrowserViewportState {
    return (
      (this.agentSize ? null : this.device) ?? {
        ...(this.agentSize ?? this.paneSize),
        deviceScaleFactor: 2,
        presetId: 'responsive',
        orientation: 'landscape',
        mobile: false,
      }
    );
  }

  private push() {
    const socket = this.socket;
    if (!socket) return;
    const viewport = this.viewport();
    socket.emit(
      JSON.stringify({
        type: 'state',
        url: PAGE_URL,
        title: 'Orders',
        canGoBack: true,
        canGoForward: false,
        isLoading: this.loading,
        status: 'ready',
        devToolsTargetId: 'mock',
        debuggerPaused: false,
        viewport,
        navigationError: null,
      }),
    );
    this.draw(viewport.width, viewport.height);
    this.canvas.toBlob(
      (blob) => void blob?.arrayBuffer().then((buffer) => socket.emit(buffer)),
      'image/jpeg',
      0.94,
    );
  }

  // The page is somebody's web app, not Isagi, so it has its own colors.
  private draw(width: number, height: number) {
    this.canvas.width = width * 2;
    this.canvas.height = height * 2;
    const ctx = this.canvas.getContext('2d')!;
    ctx.scale(2, 2);
    ctx.textBaseline = 'middle';
    const text = (value: string, x: number, y: number, font: string, color: string) => {
      ctx.font = `${font} system-ui, sans-serif`;
      ctx.fillStyle = color;
      ctx.fillText(value, x, y);
    };
    ctx.fillStyle = this.colors.ground;
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = this.colors.bar;
    ctx.fillRect(0, 0, width, 48);
    text('Fernway Supply', 24, 24, '600 15px', '#f6f3ea');
    text('Orders', 24, 84, '600 22px', this.colors.ink);
    text(`${this.packed.size} of ${ROWS.length} packed`, 24, 112, '13px', this.colors.soft);
    ROWS.forEach(([id, name, total], row) => {
      const y = ROW_TOP + row * ROW_HEIGHT;
      const done = this.packed.has(row);
      ctx.fillStyle = this.colors.line;
      ctx.fillRect(24, y, width - 48, 1);
      ctx.beginPath();
      ctx.roundRect(24, y + 19, 18, 18, 4);
      ctx.fillStyle = done ? '#2f7d5f' : this.colors.box;
      ctx.fill();
      ctx.strokeStyle = done ? '#2f7d5f' : '#b9b7ab';
      ctx.stroke();
      if (done) {
        ctx.beginPath();
        ctx.moveTo(28, y + 28);
        ctx.lineTo(32, y + 32);
        ctx.lineTo(38, y + 24);
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.lineWidth = 1;
      }
      text(name, 56, y + 21, '600 14px', this.colors.ink);
      text(id, 56, y + 39, '12px', this.colors.soft);
      ctx.textAlign = 'right';
      text(total, width - 24, y + 28, '14px', this.colors.ink);
      ctx.textAlign = 'left';
    });
  }
}

class FakeSocket extends EventTarget {
  binaryType = 'arraybuffer';
  readyState: number = WebSocket.CONNECTING;

  constructor(private readonly onSend: (message: BrowserStreamClientMessage) => void) {
    super();
  }
  open() {
    if (this.readyState !== WebSocket.CONNECTING) return;
    this.readyState = WebSocket.OPEN;
    this.dispatchEvent(new Event('open'));
  }
  emit(data: string | ArrayBuffer) {
    if (this.readyState === WebSocket.OPEN) {
      this.dispatchEvent(new MessageEvent('message', { data }));
    }
  }
  send(data: string) {
    this.onSend(JSON.parse(data) as BrowserStreamClientMessage);
  }
  close() {
    this.readyState = WebSocket.CLOSED;
  }
}
