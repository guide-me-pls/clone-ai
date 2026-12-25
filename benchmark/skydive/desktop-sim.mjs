// Simulated desktop MCP server implementing Clone AI's `computer-use` contract
// (semantic snapshot/ref, normalized clicks, user-priority guard, batch semantics).
// Deterministic virtual clock so scenarios are reproducible without touching
// the user's real mouse, keyboard or foreground windows.

export function createSimDesktop(initialScenario) {
  const state = structuredClone(initialScenario.state);
  const log = [];
  let clockMs = 0;
  let lastUserEventMs = -10_000; // ms timestamp of last user input
  let lastAgentInputMs = -10_000;
  let lastObservedCursor = { x: 0.5, y: 0.5 };
  let references = new Map();
  let refCounter = 0;
  let snapshotSaved = false;
  let cancelledFlag = false;
  let mutationCount = 0;
  let afterMutationHook = null;
  const allowedBundleIds = new Set(initialScenario.allowedBundleIds ?? ["com.example.Editor"]);

  const emit = (type, data = {}) => log.push({ type, ...data, at: clockMs });

  function makeRef(node) {
    refCounter += 1;
    const ref = `r${refCounter}`;
    references.set(ref, node.id);
    return ref;
  }

  function nodesForSnapshot() {
    const nodes = [];
    for (const win of state.windows) {
      if (!win.open || win.bundleId !== state.foregroundBundleId) continue;
      nodes.push({ role: "AXWindow", title: win.title, bounds: { x: 0, y: 0, width: 1000, height: 700 } });
      for (const control of win.controls) {
        if (control.hidden) continue;
        const isSecure = control.secure === true || control.role === "AXSecureTextField";
        const node = isSecure
          ? { role: control.role, title: control.title, secure: true, enabled: control.enabled !== false, bounds: control.bounds }
          : { role: control.role, title: control.title, value: control.value ?? "", enabled: control.enabled !== false, bounds: control.bounds };
        if (["AXButton", "AXCheckBox", "AXRadioButton"].includes(control.role) || ["AXTextField", "AXTextArea"].includes(control.role)) {
          node.ref = makeRef(control);
          node.center = { x: control.bounds.x / 1000 + control.bounds.width / 2000, y: control.bounds.y / 700 + control.bounds.height / 1400 };
        }
        nodes.push(node);
      }
      for (const statusLine of win.labels ?? []) {
        nodes.push({ role: "AXStaticText", value: statusLine, title: "" });
      }
    }
    return nodes;
  }

  function ensureUserNotActive() {
    if (clockMs - lastAgentInputMs < 250) return true;
    if (clockMs - lastUserEventMs < 300) {
      emit("user-priority-refused", { lastUserEventMs, clockMs });
      return false;
    }
    lastObservedCursor = { x: lastObservedCursor.x, y: lastObservedCursor.y };
    return true;
  }

  function currentWindowOrThrow() {
    if (!allowedBundleIds.has(state.foregroundBundleId)) {
      throw new Error(`The frontmost app (${state.foregroundBundleId}) is not in the allowed app list.`);
    }
    const win = state.windows.find((w) => w.open && w.bundleId === state.foregroundBundleId);
    if (!win) throw new Error("Open the configured app to the foreground before acting.");
    return win;
  }

  function findControlByRef(win, ref) {
    const id = references.get(ref);
    if (!id) throw new Error("Capture the current window before acting on a control (unknown or stale reference).");
    const found = win.controls.find((c) => c.id === id && !c.hidden);
    if (!found) {
      references.clear();
      snapshotSaved = false;
      throw new Error("That reference is stale because the window changed. Take a fresh snapshot.");
    }
    return found;
  }

  function doSingleAction(name, args, preserveRefs) {
    // Advance virtual time a little per action to model real execution cost.
    clockMs += name === "set_text" ? 120 : 80;
    const win = currentWindowOrThrow();

    if (name === "press" || name === "set_text") {
      const control = findControlByRef(win, args.ref);
      if (control.secure === true || control.role === "AXSecureTextField" || control.enabled === false) throw new Error("That control is secure or disabled.");
      if (!ensureUserNotActive()) throw new Error("The user is active. Pause desktop input and take a fresh snapshot after they stop.");
      applyAction(win, name, control, args);
      if (!preserveRefs) { references.clear(); snapshotSaved = false; }
      lastAgentInputMs = clockMs;
      mutationCount += 1;
      if (afterMutationHook) afterMutationHook(mutationCount);
      return { performed: name };
    }
    if (name === "click") {
      let x, y;
      if (args.ref !== undefined) {
        const control = findControlByRef(win, args.ref);
        x = control.bounds.x + control.bounds.width / 2;
        y = control.bounds.y + control.bounds.height / 2;
      } else if (typeof args.x === "number" && typeof args.y === "number") {
        if (args.x < 0 || args.x > 1 || args.y < 0 || args.y > 1) throw new Error("x and y must be normalized window coordinates in 0..1.");
        x = args.x * 1000; y = args.y * 700;
      } else throw new Error("click needs a snapshot ref or normalized x and y.");
      if (!ensureUserNotActive()) throw new Error("The user is active. Pause desktop input and take a fresh snapshot after they stop.");
      // Hit test at point: topmost visible control covering (x, y) within this window.
      const target = [...win.controls].filter((c) => !c.hidden)
        .reverse()
        .find((c) => x >= c.bounds.x && x <= c.bounds.x + c.bounds.width && y >= c.bounds.y && y <= c.bounds.y + c.bounds.height);
      lastAgentInputMs = clockMs;
      if (!preserveRefs && args.ref !== undefined) { references.clear(); snapshotSaved = false; }
      lastObservedCursor = { x: args.x ?? x / 1000, y: args.y ?? y / 700 };
      if (target) { applyAction(win, "press", target, args); mutationCount += 1; if (afterMutationHook) afterMutationHook(mutationCount); }
      else emit("background-click", { x: Math.round(x), y: Math.round(y) });
      return { performed: "click" };
    }
    if (name === "scroll") {
      if (!ensureUserNotActive()) throw new Error("The user is active. Pause desktop input and take a fresh snapshot after they stop.");
      lastAgentInputMs = clockMs;
      emit("scroll", { deltaY: args.deltaY ?? 0 });
      win.scrollOffset = (win.scrollOffset ?? 0) + (args.deltaY ?? 3);
      if ((win.scrollOffset ?? 0) >= 3 && win.revealOnScroll) {
        for (const id of win.revealOnScroll) {
          const c = win.controls.find((ctrl) => ctrl.id === id);
          if (c) c.hidden = false;
        }
        references.clear(); snapshotSaved = false;
      }
      return { performed: "scroll" };
    }
    if (name === "press_key") {
      if (!ensureUserNotActive()) throw new Error("The user is active. Pause desktop input and take a fresh snapshot after they stop.");
      lastAgentInputMs = clockMs;
      const focusedId = win.focusedControlId ?? win.controls.find((c) => c.role === "AXTextField" || c.role === "AXTextArea")?.id;
      const field = win.controls.find((c) => c.id === focusedId);
      emit("key", { key: args.key, fieldId: field?.id });
      if (field && args.key === "return") {
        win.controls.filter((c) => c.submitTrigger === true).forEach((btn) => applyAction(win, "press", btn, {}));
      }
      return { performed: "press_key" };
    }
    throw new Error(`Unsupported action ${name}.`);
  }

  function applyAction(win, kind, control, args) {
    if (kind === "set_text") {
      if (control.role !== "AXTextField" && control.role !== "AXTextArea") throw new Error("set_text requires an editable text field.");
      control.value = String(args.text ?? "");
      emit("text-set", { controlId: control.id, value: control.value });
      if (win.onTextChange) for (const ev of win.onTextChange) {
        if (ev.fieldId === control.id) Object.assign(win, ev.patch ?? {});
      }
      return;
    }
    // press or click
    emit("control-pressed", { controlId: control.id, title: control.title });
    if (control.role === "AXCheckBox" && control.toggles !== false) {
      control.value = control.value === "1" || control.value === true ? "0" : "1";
      win[control.stateKey ?? control.id] = control.value === "1";
    }
    if (control.action) {
      if (control.action.type === "set") Object.assign(win, { [control.action.key]: control.action.value });
      if (control.action.type === "merge") Object.assign(win, control.action.patch);
      if (control.action.type === "enable") {
        for (const id of control.action.ids) {
          const c = win.controls.find((item) => item.id === id);
          if (c) c.enabled = true;
        }
      }
      if (control.action.type === "open-window") {
        const targetWin = state.windows.find((w) => w.id === control.action.windowId);
        if (targetWin) { targetWin.open = true; state.foregroundBundleId = targetWin.bundleId; }
        references.clear(); snapshotSaved = false;
      }
      if (control.action.type === "show-controls") {
        for (const id of control.action.ids) {
          const target = win.controls.find((c) => c.id === id);
          if (target) target.hidden = false;
        }
        references.clear(); snapshotSaved = false;
      }
      if (control.action.type === "reset-refs-on-change") {
        win.labelVersion = (win.labelVersion ?? 0) + 1;
        references.clear(); snapshotSaved = false;
      }
    }
    if (win.recordFieldValues) {
      for (const [key, fieldId] of Object.entries(win.recordFieldValues)) {
        const f = win.controls.find((c) => c.id === fieldId);
        if (f) win[key] = f.value ?? "";
      }
    }
  }

  const tools = [
    { name: "snapshot", description: "Read the front window of the allowlisted app, including controls and refs.", inputSchema: { type: "object", properties: {} } },
    { name: "press", description: "Press an enabled button/checkbox by snapshot ref. Args: {ref}. Single action invalidates refs.", inputSchema: { type: "object", properties: { ref: { type: "string" } }, required: ["ref"] } },
    { name: "set_text", description: "Set text of an editable field by snapshot ref. Args: {ref, text}. Single action invalidates refs.", inputSchema: { type: "object", properties: { ref: { type: "string" }, text: { type: "string" } }, required: ["ref", "text"] } },
    { name: "click", description: "Click a snapshot ref or normalized window coordinates x,y in 0..1. Args: {ref?} or {x, y}.", inputSchema: { type: "object", properties: { ref: { type: "string" }, x: { type: "number" }, y: { type: "number" } } } },
    { name: "scroll", description: "Scroll the window at ref or center. Args: {deltaY} (-20..20, positive scrolls down).", inputSchema: { type: "object", properties: { deltaY: { type: "number" } } } },
    { name: "press_key", description: "Press bounded key (return, tab, escape, space, delete) or cmd+a/v. Args: {key}.", inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] } },
    { name: "act", description: "Run up to 12 actions in order against the last snapshot, returning a fresh snapshot at the end. Stops at the first failure or if the user becomes active. Args: {actions: [{name, ...args}]}.", inputSchema: { type: "object", properties: { actions: { type: "array" } }, required: ["actions"] } },
  ];

  return {
    state,
    log,
    tools,
    advanceClock(ms) { clockMs += ms; },
    setAfterMutationHook(fn) { afterMutationHook = fn; },
    injectUserActivity(kind = "click") {
      lastUserEventMs = clockMs;
      emit("user-activity", { kind });
      if (kind === "switch-app" && initialScenario.userSwitchTargetBundleId) {
        state.foregroundBundleId = initialScenario.userSwitchTargetBundleId;
      }
    },
    simulateCancel() {
      cancelledFlag = true;
      emit("cancel-notification");
    },
    handle(name, args = {}) {
      clockMs += 20;
      try {
        if (name === "snapshot") {
          if (!allowedBundleIds.has(state.foregroundBundleId)) throw new Error("The frontmost app is not allowlisted for computer-use.");
          const win = currentWindowOrThrow();
          references.clear();
          refCounter = 0;
          snapshotSaved = true;
          cancelledFlag = false;
          return { ok: true, text: JSON.stringify({ app: win.bundleId, window: win.title, nodes: nodesForSnapshot(), note: "Coordinates in center are normalized 0..1. Refs are single-use unless used inside act." }) };
        }
        if (name === "act") {
          if (!snapshotSaved || references.size === 0) throw new Error("Capture a snapshot before calling act.");
          const actions = args.actions ?? [];
          if (!Array.isArray(actions) || actions.length === 0 || actions.length > 12) throw new Error("act requires 1..12 actions.");
          const results = [];
          const actionsInitialBundle = state.foregroundBundleId;
          for (let i = 0; i < actions.length; i += 1) {
            if (state.foregroundBundleId !== actionsInitialBundle) {
              return { isError: true, text: `The configured app is no longer in the foreground; the batch stopped after ${results.length} actions.` };
            }
            if (cancelledFlag) return { isError: true, text: `Batch cancelled by user after ${i} of ${actions.length} actions: ${JSON.stringify(results)}` };
            const winNow = state.windows.find((w) => w.open && w.bundleId === state.foregroundBundleId);
            if (!winNow || winNow.bundleId !== allowedBundleIds.values().next().value || !allowedBundleIds.has(state.foregroundBundleId)) {
              // Same as Swift batch(): if frontmost app changed mid-batch, stop immediately
              if (state.foregroundBundleId !== actionsInitialBundle) return { isError: true, text: `The configured app is no longer in the foreground; the batch stopped after ${i} actions.` };
            }
            const step = actions[i];
            try {
              const out = doSingleAction(step.name, step, true);
              results.push({ index: i, ok: true, ...out });
            } catch (error) {
              // Return fresh snapshot like the real batch tool
              const curWin = state.windows.find((w) => w.bundleId === state.foregroundBundleId);
              references.clear();
              const body = curWin ? { app: curWin.bundleId, window: curWin.title, nodes: nodesForSnapshot() } : {};
              return { isError: true, text: `Batch stopped at step ${i}: ${error.message}. Completed ${results.length}/${actions.length}. State: ${JSON.stringify(body).slice(0, 1500)}` };
            }
          }
          const curWin = state.windows.find((w) => w.bundleId === state.foregroundBundleId);
          references.clear();
          snapshotSaved = false;
          return { ok: true, text: JSON.stringify({ completed: results.length, results, nodes: curWin ? nodesForSnapshot() : [] }).slice(0, 4000) };
        }
        // Single action: refs become invalid after a non-act single write (matches Swift behavior for press/set_text)
        const result = doSingleAction(name, args, false);
        return { ok: true, text: JSON.stringify({ ...result, refreshSnapshot: true }) };
      } catch (error) {
        return { isError: true, text: error.message };
      }
    },
  };
}
