import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { Terminal } from "@xterm/headless";

const keys = new Map(Object.entries({
  enter: "\r", tab: "\t", escape: "\x1b", esc: "\x1b", backspace: "\x7f", space: " ",
  insert: "\x1b[2~", delete: "\x1b[3~", pageup: "\x1b[5~", pagedown: "\x1b[6~", "shift+tab": "\x1b[Z",
  f1: "\x1bOP", f2: "\x1bOQ", f3: "\x1bOR", f4: "\x1bOS", f5: "\x1b[15~", f6: "\x1b[17~",
  f7: "\x1b[18~", f8: "\x1b[19~", f9: "\x1b[20~", f10: "\x1b[21~", f11: "\x1b[23~", f12: "\x1b[24~",
}));
const arrows = new Map(Object.entries({ up: "A", down: "B", right: "C", left: "D", home: "H", end: "F" }));
function encodeKey(name: string, application: boolean) {
  const key = name.toLowerCase();
  if (keys.has(key)) return keys.get(key)!;
  if (arrows.has(key)) return (application ? "\x1bO" : "\x1b[") + arrows.get(key);
  if (/^ctrl\+[a-z]$/.test(key)) return String.fromCharCode(key.charCodeAt(5) - 96);
  if (/^alt\+.$/.test(key)) return "\x1b" + name.slice(4);
  throw new Error(`Unknown terminal key: ${name}`);
}

// ConPTY is the native terminal. xterm only interprets its output: never pass
// application-generated control sequences through to Pi's own terminal.
export class TerminalScreen {
  private readonly term: Terminal;
  private readonly child: ChildProcessWithoutNullStreams;
  private pendingSize?: (error?: Error) => void;
  private finalScreen?: string;
  private cursor = { x: 0, y: 0 };
  private size: { cols: number; rows: number };
  readonly ready: Promise<void>;

  constructor(child: ChildProcessWithoutNullStreams, cols: number, rows: number, changed: () => void) {
    this.child = child;
    this.size = { cols, rows };
    this.term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 0 });
    this.ready = this.awaitSize();
    // The launcher alone owns stderr. The child sees a single console for both streams.
    const control = createInterface({ input: child.stderr });
    control.on("error", err => this.pendingSize?.(err));
    control.on("line", line => {
      const match = /^SIZE (\d+) (\d+)$/.exec(line);
      if (!match) { this.pendingSize?.(new Error(line)); return; }
      const cols = Number(match[1]), rows = Number(match[2]);
      this.term.resize(cols, rows);
      this.size = { cols, rows };
      this.pendingSize?.();
    });
    child.once("error", err => this.pendingSize?.(err));
    control.once("close", () => this.pendingSize?.(new Error("ConPTY closed before size confirmation")));
    this.term.onData(reply => {
      // Automatic replies to terminal queries (e.g. cursor position).
      if (child.stdin.writable && child.stdin.writableLength < 65536) this.send(reply);
    });
    child.stdout.on("data", (chunk: Buffer) => {
      // Backpressure bounds the asynchronous parser queue on noisy programs.
      child.stdout.pause();
      this.term.write(chunk, () => { changed(); child.stdout.resume(); });
    });
  }

  private awaitSize() {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingSize?.(new Error("ConPTY size acknowledgment timed out"));
        this.child.kill();
      }, 5000);
      this.pendingSize = error => {
        clearTimeout(timer);
        this.pendingSize = undefined;
        if (error) reject(error); else resolve();
      };
    });
  }

  resize(cols: number, rows: number) {
    if (!this.child.stdin.writable || this.pendingSize) throw new Error("ConPTY is closed or busy");
    const frame = Buffer.alloc(8);
    frame.writeUInt16LE(cols, 4);
    frame.writeUInt16LE(rows, 6);
    const confirmed = this.awaitSize();
    this.child.stdin.write(frame);
    return confirmed;
  }

  private send(text: string) {
    if (!text) return; // zero length is reserved for resize
    const frame = Buffer.allocUnsafe(4 + Buffer.byteLength(text));
    frame.writeUInt32LE(frame.length - 4);
    frame.write(text, 4);
    this.child.stdin.write(frame);
  }

  write(input: string, names: string[]) {
    const suffix = names.map(k => encodeKey(k, this.term.modes.applicationCursorKeysMode)).join("");
    this.send(input.replace(/\r?\n/g, "\r") + suffix);
  }

  status() {
    if (this.finalScreen === undefined) {
      const buffer = this.term.buffer.active;
      this.cursor = { x: buffer.cursorX, y: buffer.cursorY };
    }
    return { ...this.size, cursor: this.cursor };
  }

  snapshot() {
    if (this.finalScreen !== undefined) return this.finalScreen;
    const buffer = this.term.buffer.active;
    const lines = [];
    for (let i = 0; i < this.term.rows; ++i) {
      lines.push(buffer.getLine(buffer.viewportY + i)?.translateToString(true) ?? "");
    }
    return lines.join("\n").trimEnd();
  }

  finish(done: () => void) {
    // A fast exit can overtake the last asynchronous VT parse.
    this.term.write("", () => {
      this.status();
      this.finalScreen = this.snapshot();
      this.term.dispose();
      done();
    });
  }
}
