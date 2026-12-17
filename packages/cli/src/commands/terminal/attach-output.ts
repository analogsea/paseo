import { StringDecoder } from "node:string_decoder";

const DISPLAY_CSI = /^[\d;:]*[@ABCDEFGHIJKLMPSTXZ`adefgmrsu]$/;
const DISPLAY_MODE =
  /^\?(?:1|6|7|9|12|25|47|1000|1002|1003|1004|1005|1006|1015|1016|1047|1048|1049|2004|2026)(?:;\d+)*[hl]$/;
const ESC_DISPLAY = /^[78DEMH=>]$/;
const CURSOR_STYLE = /^\d* q$/;
const CHARSET = /^[()*+][0AB]$/;
const ESC = "\x1b";

function isDisplayCsi(sequence: string): boolean {
  if (DISPLAY_MODE.test(sequence)) {
    // Validate every parameter independently so a safe mode cannot smuggle another operation.
    const modes = sequence.slice(1, -1).split(";");
    return modes.every((mode) => DISPLAY_MODE.test(`?${mode}h`));
  }
  return (DISPLAY_CSI.test(sequence) && !/;.*T$/.test(sequence)) || CURSOR_STYLE.test(sequence);
}

// The remote PTY drives the local emulator. Permit display and terminal input modes,
// while keeping host control strings and terminal queries away from the local device.
export class AttachOutput {
  private readonly decoder = new StringDecoder("utf8");
  private mode: "text" | "escape" | "csi" | "osc" | "string" = "text";
  private sequence = "";
  private stringEscape = false;

  reset(): void {
    this.decoder.end();
    this.mode = "text";
    this.sequence = "";
    this.stringEscape = false;
  }

  write(bytes: Uint8Array): string {
    let output = "";
    for (const char of this.decoder.write(
      Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    )) {
      output += this.consume(char);
    }
    return output;
  }

  private consume(char: string): string {
    if (char === "\x18" || char === "\x1a") {
      this.mode = "text";
      this.sequence = "";
      this.stringEscape = false;
      return "";
    }
    if (this.mode === "osc" || this.mode === "string") {
      return this.consumeControlString(char);
    }
    if (char === ESC || char === "\x9b") {
      this.mode = char === ESC ? "escape" : "csi";
      this.sequence = "";
      return "";
    }
    if (/[\x90\x98\x9d\x9e\x9f]/.test(char)) {
      this.mode = char === "\x9d" ? "osc" : "string";
      this.stringEscape = false;
      return "";
    }
    if (this.mode === "escape") return this.consumeEscape(char);
    if (this.mode === "csi") return this.consumeCsi(char);

    const code = char.charCodeAt(0);
    const printable = code >= 0x20 && (code < 0x7f || code > 0x9f);
    return printable || "\b\t\n\r".includes(char) ? char : "";
  }

  private consumeControlString(char: string): string {
    if (
      char === "\x9c" ||
      (char === "\x07" && this.mode === "osc") ||
      (char === "\\" && this.stringEscape)
    ) {
      this.mode = "text";
    } else if (this.stringEscape) {
      // ESC not followed by ST aborts the old string and starts a new escape.
      this.mode = "escape";
      this.sequence = "";
      this.stringEscape = false;
      return this.consume(char);
    }
    this.stringEscape = char === ESC;
    return "";
  }

  private consumeEscape(char: string): string {
    if (!this.sequence && char === "[") {
      this.mode = "csi";
      return "";
    }
    if (!this.sequence && /[\]PX^_]/.test(char)) {
      this.mode = char === "]" ? "osc" : "string";
      this.stringEscape = false;
      return "";
    }
    if (/[ -/]/.test(char)) {
      this.append(char);
      return "";
    }

    this.mode = "text";
    const sequence = this.sequence + char;
    return ESC_DISPLAY.test(sequence) || CHARSET.test(sequence) ? ESC + sequence : "";
  }

  private consumeCsi(char: string): string {
    if (!/[@-~]/.test(char)) {
      this.append(char);
      return "";
    }
    this.mode = "text";
    const sequence = this.sequence + char;
    return isDisplayCsi(sequence) ? ESC + "[" + sequence : "";
  }

  private append(char: string): void {
    // An overlong or malformed sequence stays blocked through its final byte.
    if (this.sequence === "\0") return;
    this.sequence = this.sequence.length < 128 ? this.sequence + char : "\0";
  }
}
