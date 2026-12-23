import { captureJpeg } from "./cdp.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const PIXEL_TOOL_SERVER_ID = "cu";

const KEY_CODES = {
  Enter: { code: "Enter", vk: 13 },
  Tab: { code: "Tab", vk: 9 },
  Escape: { code: "Escape", vk: 27 },
  Backspace: { code: "Backspace", vk: 8 },
  Delete: { code: "Delete", vk: 46 },
  ArrowUp: { code: "ArrowUp", vk: 38 },
  ArrowDown: { code: "ArrowDown", vk: 40 },
  ArrowLeft: { code: "ArrowLeft", vk: 37 },
  ArrowRight: { code: "ArrowRight", vk: 39 },
  Home: { code: "Home", vk: 36 },
  End: { code: "End", vk: 35 },
  PageUp: { code: "PageUp", vk: 33 },
  PageDown: { code: "PageDown", vk: 34 },
  " ": { code: "Space", vk: 32 },
  Space: { code: "Space", vk: 32 },
};

export function pixelToolDeclarations({ width = 1280, height = 800 } = {}) {
  const pointProps = {
    x: { type: "number", description: "X pixel from the left edge of the screen (0 to width)." },
    y: { type: "number", description: "Y pixel from the top edge of the screen (0 to height)." },
  };
  return [
    {
      name: "screenshot",
      risk: "read",
      description: `Take a screenshot of the current screen (${width}x${height} pixels). Returns an image plus the current URL. Call this first and after actions to verify the visible result.`,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "click",
      risk: "write",
      description: "Left-click at a screen pixel coordinate. Args: {x, y, button?: 'left'|'right'|'middle', count?: 1|2}. Returns the new screenshot.",
      inputSchema: {
        type: "object",
        properties: { ...pointProps, button: { type: "string", enum: ["left", "right", "middle"] }, count: { type: "integer", minimum: 1, maximum: 2 } },
        required: ["x", "y"],
      },
    },
    {
      name: "type",
      risk: "write",
      description: "Type text into the currently focused input (does not click first; click the field first). Args: {text: string}. Returns the new screenshot.",
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    },
    {
      name: "key",
      risk: "write",
      description: "Press one key with optional modifiers. Args: {key: 'Enter'|'Tab'|'Escape'|'Backspace'|'Delete'|'ArrowUp'|'ArrowDown'|'ArrowLeft'|'ArrowRight'|'Home'|'End'|'PageUp'|'PageDown'|'a'..'z'|..., modifiers?: ['ctrl'|'alt'|'shift'|'meta'|'cmd']}. Returns the new screenshot.",
      inputSchema: {
        type: "object",
        properties: { key: { type: "string" }, modifiers: { type: "array", items: { type: "string" } } },
        required: ["key"],
      },
    },
    {
      name: "scroll",
      risk: "write",
      description: "Scroll the mouse wheel at (x, y). Positive deltaY scrolls down, negative scrolls up. Args: {x, y, deltaY, deltaX?: number}. Returns the new screenshot.",
      inputSchema: {
        type: "object",
        properties: { ...pointProps, deltaY: { type: "number" }, deltaX: { type: "number" } },
        required: ["x", "y", "deltaY"],
      },
    },
    {
      name: "drag",
      risk: "write",
      description: "Press the left mouse button at (x1, y1), drag to (x2, y2), and release. Args: {x1, y1, x2, y2, steps?: number}. Returns the new screenshot.",
      inputSchema: {
        type: "object",
        properties: { x1: pointProps.x, y1: pointProps.y, x2: pointProps.x, y2: pointProps.y, steps: { type: "integer", minimum: 2, maximum: 60 } },
        required: ["x1", "y1", "x2", "y2"],
      },
    },
    {
      name: "wait",
      risk: "read",
      description: "Wait for a number of milliseconds (max 3000) without input, then return a fresh screenshot. Args: {ms: number}.",
      inputSchema: { type: "object", properties: { ms: { type: "number", minimum: 0, maximum: 3000 } }, required: ["ms"] },
    },
  ];
}

export function createPixelToolExecutor(session, options = {}) {
  const settleMs = options.settleMs ?? 150;
  const pageFilter = options.pageFilter ?? (() => true);
  const callLog = [];
  let actionCount = 0;

  const finish = async (name, note, isError = false, withImage = true) => {
    const currentUrl = await session.cdp.evaluate("location.href").catch(() => "");
    const allowed = pageFilter(currentUrl);
    const text = allowed ? (note ?? (isError ? `${name} failed` : `${name} completed`)) : "The browser left the approved page.";
    if (!isError && withImage) {
      const image = await captureJpeg(session.cdp, options.jpegQuality ?? 80);
      return {
        isError: false,
        content: [
          { type: "text", text: `${text}\nScreen is ${session.width}x${session.height} pixels.` },
          { type: "image", data: image, mimeType: "image/jpeg" },
        ],
      };
    }
    return { isError, content: [{ type: "text", text }] };
  };

  const mouse = (type, x, y, extra = {}) => session.cdp.send("Input.dispatchMouseEvent", {
    type, x: Math.round(x), y: Math.round(y), button: "left", clickCount: type === "mousePressed" || type === "mouseReleased" ? 1 : 0, ...extra,
  });

  return {
    callLog,
    get actionCount() { return actionCount; },
    async execute(name, rawArgs = {}) {
      const args = rawArgs ?? {};
      const startedAt = Date.now();
      let result;
      try {
        const num = (value) => {
          const parsed = Number(value);
          if (!Number.isFinite(parsed)) throw new Error(`Expected a finite number, got ${JSON.stringify(value)}`);
          return Math.round(parsed);
        };
        if (name === "screenshot") {
          result = await finish("screenshot", "Current screenshot.");
        } else if (name === "click") {
          const x = num(args.x);
          const y = num(args.y);
          if (x < 0 || y < 0 || x > session.width || y > session.height) throw new Error(`Point (${x}, ${y}) is outside the ${session.width}x${session.height} screen.`);
          const button = args.button === "right" || args.button === "middle" ? args.button : "left";
          const count = args.count === 2 ? 2 : 1;
          actionCount += 1;
          await mouse("mouseMoved", x, y);
          for (let index = 0; index < count; index += 1) {
            await mouse("mousePressed", x, y, { button, clickCount: index + 1 });
            await mouse("mouseReleased", x, y, { button, clickCount: index + 1 });
          }
          await sleep(settleMs);
          result = await finish("click", `Clicked (${x}, ${y}).`);
        } else if (name === "type") {
          const text = String(args.text ?? "");
          if (text.length > 2000) throw new Error("type accepts at most 2000 characters per call.");
          actionCount += 1;
          await session.cdp.send("Input.insertText", { text });
          await sleep(settleMs);
          result = await finish("type", `Typed ${text.length} characters.`);
        } else if (name === "key") {
          const key = String(args.key ?? "");
          const lower = key.toLowerCase();
          const mods = (Array.isArray(args.modifiers) ? args.modifiers : []).map((item) => String(item).toLowerCase());
          const modFlags = (mods.includes("alt") ? 1 : 0) | (mods.includes("ctrl") || mods.includes("control") ? 2 : 0) | (mods.includes("meta") || mods.includes("cmd") || mods.includes("command") ? 4 : 0) | (mods.includes("shift") ? 8 : 0);
          const special = KEY_CODES[key] ?? KEY_CODES[lower];
          if (special === undefined && key.length !== 1) throw new Error(`Unsupported key ${JSON.stringify(key)}.`);
          actionCount += 1;
          const params = {
            key: key === "Space" ? " " : key,
            code: special?.code ?? (lower.length === 1 && /[a-z0-9]/.test(lower) ? `Key${lower.toUpperCase()}` : key),
            windowsVirtualKeyCode: special?.vk ?? (lower.length === 1 ? lower.toUpperCase().charCodeAt(0) : 0),
            modifiers: modFlags,
          };
          // Modifier shortcuts and non-character keys must use rawKeyDown so
          // Chromium dispatches editing commands (Ctrl/Cmd+A, Tab, Enter) instead
          // of treating the key event as a text insertion.
          // 带修饰键的快捷键与非字符键必须用 rawKeyDown，否则 Chromium 会把它当成文本输入而非编辑命令。
          const downType = modFlags !== 0 || special !== undefined ? "rawKeyDown" : "keyDown";
          for (const mod of mods) {
            const vk = mod === "ctrl" || mod === "control" ? 17 : mod === "alt" ? 18 : mod === "shift" ? 16 : mod === "meta" || mod === "cmd" || mod === "command" ? 91 : 0;
            if (vk > 0) await session.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: mod === "meta" ? "Meta" : mod === "ctrl" ? "Control" : mod, windowsVirtualKeyCode: vk, modifiers: modFlags });
          }
          await session.cdp.send("Input.dispatchKeyEvent", { type: downType, ...params, commands: key.toLowerCase() === "a" && (modFlags & 6) !== 0 ? ["SelectAll"] : undefined });
          if (downType === "keyDown" && key.length === 1 && key !== " ") {
            await session.cdp.send("Input.dispatchKeyEvent", { type: "char", text: key, ...params });
          }
          await session.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...params });
          for (const mod of [...mods].reverse()) {
            const vk = mod === "ctrl" || mod === "control" ? 17 : mod === "alt" ? 18 : mod === "shift" ? 16 : mod === "meta" || mod === "cmd" || mod === "command" ? 91 : 0;
            if (vk > 0) await session.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: mod === "meta" ? "Meta" : mod === "ctrl" ? "Control" : mod, windowsVirtualKeyCode: vk, modifiers: 0 });
          }
          await sleep(settleMs);
          result = await finish("key", `Pressed ${key}.`);
        } else if (name === "scroll") {
          const x = num(args.x);
          const y = num(args.y);
          const deltaY = Number(args.deltaY);
          const deltaX = Number(args.deltaX ?? 0);
          if (!Number.isFinite(deltaY)) throw new Error("deltaY must be a finite number.");
          actionCount += 1;
          await mouse("mouseWheel", x, y, { deltaX, deltaY });
          await sleep(settleMs + 80);
          result = await finish("scroll", `Scrolled by (${deltaX}, ${deltaY}) at (${x}, ${y}).`);
        } else if (name === "drag") {
          const x1 = num(args.x1);
          const y1 = num(args.y1);
          const x2 = num(args.x2);
          const y2 = num(args.y2);
          const steps = Math.max(2, Math.min(60, Number(args.steps ?? 12) || 12));
          actionCount += 1;
          await mouse("mouseMoved", x1, y1);
          await mouse("mousePressed", x1, y1, { button: "left", clickCount: 1 });
          for (let step = 1; step <= steps; step += 1) {
            const ratio = step / steps;
            await mouse("mouseMoved", x1 + (x2 - x1) * ratio, y1 + (y2 - y1) * ratio, { buttons: 1 });
            await sleep(12);
          }
          await mouse("mouseReleased", x2, y2, { button: "left", clickCount: 1 });
          await sleep(settleMs);
          result = await finish("drag", `Dragged from (${x1}, ${y1}) to (${x2}, ${y2}).`);
        } else if (name === "wait") {
          const ms = Math.max(0, Math.min(3000, Number(args.ms) || 0));
          await sleep(ms);
          result = await finish("wait", `Waited ${ms} ms.`);
        } else {
          result = { isError: true, content: [{ type: "text", text: `Unknown tool ${name}.` }] };
        }
      } catch (error) {
        result = { isError: true, content: [{ type: "text", text: `${name} error: ${error instanceof Error ? error.message : String(error)}` }] };
      }
      callLog.push({
        index: callLog.length + 1,
        tool: name,
        args: summarizeArgs(args),
        isError: result.isError,
        durationMs: Date.now() - startedAt,
      });
      return result;
    },
  };
}

function summarizeArgs(args) {
  const out = {};
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string") out[key] = value.slice(0, 80);
    else if (typeof value === "number" || typeof value === "boolean") out[key] = value;
    else if (Array.isArray(value)) out[key] = value.slice(0, 6);
  }
  return out;
}
