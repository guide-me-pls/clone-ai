const MAIN_CONVERSATION_ID = "main-agent-conversation";
const $ = (id) => document.getElementById(id);
const ui = window.CloneUI;
const SIMPLE_EXPERIENCE_STORAGE_KEY = "clone-ai:simple-experience";
const UNREAD_SESSIONS_STORAGE_KEY = "clone-ai:unread-sessions";
const DEFAULT_SIMPLE_EXPERIENCE = Object.freeze({
  voiceAutoSend: true,
  schedules: false,
  workbench: false,
  mobile: false,
  memory: false,
  advanced: false,
});
function readSimpleExperiencePreferences() {
  const preferences = { ...DEFAULT_SIMPLE_EXPERIENCE };
  try {
    if (typeof localStorage === "undefined") return preferences;
    const parsed = JSON.parse(localStorage.getItem(SIMPLE_EXPERIENCE_STORAGE_KEY) || "null");
    if (parsed && typeof parsed === "object") {
      for (const key of Object.keys(preferences)) {
        if (typeof parsed[key] === "boolean") preferences[key] = parsed[key];
      }
    }
  } catch {
    // A damaged local preference must never block the voice-first shell. 损坏的本地偏好不得阻塞语音优先外壳。
  }
  return preferences;
}
function readUnreadSessions() {
  try {
    if (typeof localStorage === "undefined") return new Set();
    const parsed = JSON.parse(localStorage.getItem(UNREAD_SESSIONS_STORAGE_KEY) || "[]");
    return new Set(Array.isArray(parsed)
      ? parsed.filter((id) => typeof id === "string" && id.length > 0)
      : []);
  } catch {
    return new Set();
  }
}
const state = {
  signatures: {},
  drafts: new Map(),
  dashboard: null,
  selectedId: localStorage.getItem("clone-ai:selected-session"),
  unreadSessions: readUnreadSessions(),
  sessionTitleEditor: null,
  sessionContextMenuId: null,
  sessionContextMenuReturnFocus: null,
  composingNew: false,
  // A task whose first message has not been sent yet. Minting it at send time
  // would give a retry a second conversation; minting it on "new task" lets a
  // failed send keep the same task id.
  // 尚未发送第一条消息的任务。到发送时才生成会让重试产生第二个对话；在"新请求"时生成，
  // 失败的发送就能保住同一个任务 id。
  newConversationId: null,
  // Live turns keyed by conversation. One task streaming must not lock the
  // composer for another task, and a completion may only change the selection
  // of the conversation it belongs to.
  // 按对话记录正在运行的回合。一个任务的流不应锁住另一个任务的输入框；回合完成也只能改变
  // 它所属对话的选择状态。
  streams: new Map(),
  // The exact cards/query nodes mounted for a live turn, keyed while routing by
  // the turn id and afterwards by conversation id. Keeping the nodes (and a
  // snapshot of the view they were attached to) lets a temporary selection
  // change restore the same live DOM instead of cloning or replacing it.
  // 实时回合实际挂载的卡片/请求节点：路由时以 turn id 为键，确定对话后改用
  // conversation id。保留节点（及其所在视图快照）使临时切换会话后恢复同一份实时 DOM。
  liveViews: new Map(),
  // A new-request send is being routed to a Main Agent; a periodic refresh must
  // not wipe the live card before the stream starts.
  // 新请求正在被路由到 Main Agent；周期刷新不得在流开始前抹掉实时卡片。
  routing: false,
  // What was selected when "新请求" was pressed, so the router can decide between
  // continuing it and starting a fresh Main Agent.
  // 按下"新请求"时选中的内容，供路由器在沿用与新开 Main Agent 之间判断。
  routeContext: null,
  streaming: false,
  sessionEpoch: 0,
  refreshTimer: null,
  scrollPositions: new Map(),
  openDisclosures: new Map(),
  disclosureScrollPositions: new Map(),
  schedules: [],
  // The workbench is one product surface over three facts the runtime already
  // owns: deliverables derived from Journal evidence, curated starters, and
  // measured health. It never becomes a second source of truth.
  // 工作台是运行时已经拥有的三类事实之上的单一产品面：从 Journal 证据派生的成果、精选
  // 起点与实测健康。它绝不成为第二个事实来源。
  workbench: null,
  workbenchLoading: false,
  workbenchReloadPending: false,
  workbenchError: null,
  workbenchReturnFocus: null,
  outcomePreviews: new Map(),
  outcomePreviewRequests: new Map(),
  currentSession: null,
  // A backlog of failed follow-ups renders as one summary row until the owner
  // expands it; the flag survives the 3-second refresh.
  // 一堆失败跟进在所有者展开前显示为一行摘要；该标记跨越 3 秒刷新保留。
  opportunitiesExpanded: false,
  settings: null,
  toolsCatalog: null,
  toolsLoading: false,
  emailConnector: null,
  emailConnectorLoading: false,
  emailConnectorProvider: "gmail",
  toolsProbe: [],
  toolsProbed: false,
  gateways: [],
  gatewayLoading: false,
  situation: null,
  config: null,
  authority: null,
  authorityLoading: false,
  exportDestination: null,
  whatsapp: null,
  whatsappLoading: false,
  whatsappDirty: false,
  modelOptions: [],
  modelOptionDefaults: { model: "", effort: "" },
  modelOptionsLoaded: false,
  modelOptionsLoading: false,
  modelProviders: [],
  modelProvidersLoaded: false,
  modelProvidersLoading: false,
  modelAccounts: [],
  modelAccountsLoaded: false,
  modelAccountsLoading: false,
  modelAccountBusy: "",
  modelAccountNotice: "",
  modelMagpieOpen: false,
  modelMagpieEndpoint: "",
  modelMagpieKey: "",
  modelMagpiePick: "",
  providerForm: { platform: "", providerId: "", baseUrl: "", apiKey: "", model: "", models: [], busy: false, error: "", success: "" },
  // The model/effort saved with each conversation, as served by the daemon.
  // 守护进程返回的、每个对话保存的模型/强度。
  turnChoices: {},
  composerChoiceOpen: false,
  contextLedger: null,
  contextLedgerConversation: "",
  contextLedgerFetchedAt: 0,
  contextPopoverOpen: false,
  contextCompacting: false,
  contextCompactionNotice: "",
  memories: [],
  settingsSection: "agents",
  simpleExperience: readSimpleExperiencePreferences(),
  autoGatewayError: "",
  locale: "zh-CN",
  strings: {},
  attachments: [],
  attachmentsPending: [],
  attachmentsPreparing: 0,
  attachmentsPreparingSince: 0,
  refreshing: false,
  refreshPending: null,
  // The subagent row a click asked to see, until its record renders. Starting
  // there — rather than at the top of the record — is what "jump into it" means.
  // 点击要求查看的子 Agent 行，直到它的记录渲染出来。从那里而不是记录顶部开始，
  // 才是"跳转进去"的意思。
  agentFocus: null,
  // The tools settings page shows one of three: the list, one server's tools,
  // or one marketplace entry's install form. A jump replaces the list; the
  // back control returns to it.
  // 工具设置页只显示三种之一：列表、某个服务器的工具、或某个市场条目的安装表单。
  // 跳转会替换列表，返回控件回到列表。
  toolsStack: [],
  toolsRegistry: [],
  toolsMarketResults: [],
  toolsMarketTotal: 0,
  toolsMarketQuery: "",
  toolsMarketLoading: false,
  toolsMarketLoaded: false,
  toolsMarketError: null,
  skillsRegistry: [],
  skillsMarketResults: [],
  skillsMarketTotal: 0,
  skillsMarketQuery: "",
  skillsMarketLoading: false,
  skillsMarketLoaded: false,
  skillsMarketError: null,
  skillDetails: new Map(),
  toolsListScroll: 0,
  // The conversation's jump list: one anchor per owner request, and the panel
  // that lists them. The anchors are read from the rendered content, so a
  // refresh rebuilds the list and the targets together.
  // 对话的跳转列表：每次所有者请求一个锚点，以及列出它们的浮层。锚点读自渲染出的内容，
  // 因此一次刷新会同时重建列表与目标。
  outlineOpen: false,
  outlineTargets: [],
  outlineFrame: 0,
  // The command palette is a keyboard-first launcher over existing owner
  // actions. It never owns a second copy of an action.
  // 命令面板是覆盖既有所有者动作的键盘优先启动器，不拥有动作的第二份实现。
  commandPaletteOpen: false,
  commandPaletteIndex: 0,
  commandPaletteItems: [],
  commandPaletteReturnFocus: null,
  settingsReturnFocus: null,
  settingsReturnSection: null,
  schedulesReturnFocus: null,
  slashItems: [],
  slashIndex: 0,
  slashError: "",
  mentionItems: [],
  mentionIndex: 0,
  mentionQuery: null,
  mentionSnapshots: new Set(),
  workbenchOpen: false,
  workbenchTab: "files",
  workbenchFiles: [],
  workbenchRoots: [],
  workbenchFileQuery: "",
  workbenchFilesLoaded: false,
  workbenchTraces: [],
  workbenchCommands: [],
  theme: "light",
};
const liveCopySources = new WeakMap();
// Matches the server parser and the Claude apps' per-message cap.
// 与服务端解析器及 Claude 应用的每消息上限一致。
const MAX_ATTACHMENTS = 20;
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;
const MAX_BINARY_DOCUMENT_BYTES = 10 * 1024 * 1024;
const MAX_DOCUMENT_CHARS = 50_000;
const MAX_TOTAL_DOCUMENT_CHARS = 100_000;
// Files are independent; a video frame no longer blocks the images and text
// behind it. Three readers keep a strong machine busy without decoding several
// large photos at once.
// 文件彼此独立；视频抽帧不再挡住后面的图片与文本。三路读取让强劲的机器保持忙碌，
// 又不会同时解码多张大照片。
const ATTACHMENT_PREPARE_CONCURRENCY = 3;
// The chip is 76 px wide and the live card 120 px; 240 px covers both at 2x DPR.
// chip 宽 76px，实时卡片 120px；240px 在 2x DPR 下同时覆盖两者。
const ATTACHMENT_THUMBNAIL_SIZE = 240;
const attachmentPreviewUrls = new Set();
// One global limiter, not one per batch: two overlapping pastes must not decode
// six photos at once. The waiting queue hands a freed slot to the next task.
// 全局只有一个限流器，而不是每个批次一个：两次重叠的粘贴不能同时解码六张照片。等待队列
// 把释放的槽位交给下一个任务。
const attachmentPrepareSlots = { active: 0, waiting: [] };
let attachmentBatch = Promise.resolve();
let attachmentBatchSequence = 0;

function takeAttachmentPrepareSlot() {
  if (attachmentPrepareSlots.active < ATTACHMENT_PREPARE_CONCURRENCY) {
    attachmentPrepareSlots.active += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => attachmentPrepareSlots.waiting.push(resolve));
}

function releaseAttachmentPrepareSlot() {
  const next = attachmentPrepareSlots.waiting.shift();
  if (next !== undefined) next();
  else attachmentPrepareSlots.active = Math.max(0, attachmentPrepareSlots.active - 1);
}
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const DOCM_MIME = "application/vnd.ms-word.document.macroEnabled.12";
const DOC_MIME = "application/msword";
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const XLSM_MIME = "application/vnd.ms-excel.sheet.macroEnabled.12";
const XLS_MIME = "application/vnd.ms-excel";
const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const PPTM_MIME = "application/vnd.ms-powerpoint.presentation.macroEnabled.12";
const PPT_MIME = "application/vnd.ms-powerpoint";
const ODT_MIME = "application/vnd.oasis.opendocument.text";
const ODS_MIME = "application/vnd.oasis.opendocument.spreadsheet";
const ODP_MIME = "application/vnd.oasis.opendocument.presentation";
const EPUB_MIME = "application/epub+zip";
const RTF_MIME = "application/rtf";
const EML_MIME = "message/rfc822";
const BINARY_DOCUMENT_MIME_BY_EXTENSION = {
  pdf: "application/pdf",
  doc: DOC_MIME,
  dot: DOC_MIME,
  docx: DOCX_MIME,
  dotx: DOCX_MIME,
  docm: DOCM_MIME,
  xls: XLS_MIME,
  xlt: XLS_MIME,
  xlsx: XLSX_MIME,
  xltx: XLSX_MIME,
  xlsm: XLSM_MIME,
  ppt: PPT_MIME,
  pot: PPT_MIME,
  pptx: PPTX_MIME,
  potx: PPTX_MIME,
  pptm: PPTM_MIME,
  odt: ODT_MIME,
  ott: ODT_MIME,
  ods: ODS_MIME,
  ots: ODS_MIME,
  odp: ODP_MIME,
  otp: ODP_MIME,
  epub: EPUB_MIME,
  rtf: RTF_MIME,
  eml: EML_MIME,
};
const BINARY_DOCUMENT_MIMES = new Map(Object.values(BINARY_DOCUMENT_MIME_BY_EXTENSION).map((mime) => [mime.toLowerCase(), mime]));
const TEXT_EXTENSIONS = new Set([
  "txt", "text", "md", "markdown", "mdx", "rst", "adoc", "tex",
  "csv", "tsv", "json", "jsonl", "ndjson", "yaml", "yml", "toml", "xml", "html", "htm",
  "css", "scss", "less", "js", "mjs", "cjs", "jsx", "ts", "tsx", "py", "rb", "go", "rs",
  "java", "kt", "kts", "swift", "c", "h", "cc", "cpp", "hpp", "cs", "php", "sh", "bash",
  "zsh", "fish", "sql", "log", "ini", "cfg", "conf", "env", "diff", "patch", "graphql",
  "gql", "proto", "make", "mk", "ipynb", "ics", "vcf", "srt", "vtt", "org", "textile",
]);
const documentIcon = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4"/><path d="M9 12h6M9 16h6"/></svg>`;

function attachmentDocumentCharacters() {
  return state.attachments.reduce((total, item) => total + (item.kind === "document" ? item.text.length : 0), 0);
}

function shortName(name, limit = 22) {
  const value = String(name ?? "");
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function renderAttachments() {
  const host = $("attachment-preview");
  if (!host) return;
  const pending = state.attachmentsPending;
  host.hidden = state.attachments.length === 0 && pending.length === 0;
  const prepared = state.attachments.map((item, index) => {
    const remove = `<button type="button" data-remove-attachment="${index}" aria-label="移除附件">×</button>`;
    if (item.kind === "document" || item.kind === "binary-document") {
      return `<div class="attachment-chip document" title="${escape(item.name)}"><div class="attachment-doc">${documentIcon}<div class="attachment-doc-text"><b>${escape(shortName(item.name))}</b><small>${escape(formatBytes(item.size))}</small></div></div>${remove}</div>`;
    }
    return `<div class="attachment-chip" title="${escape(item.name)}"><img src="${item.previewUrl}" alt="${escape(item.name)}" />${remove}</div>`;
  }).join("");
  // A chip appears before the bytes are read, so a video or a slow disk never
  // leaves the composer looking as if nothing was selected.
  // 先出现 chip、后读字节，因此视频或慢速磁盘不会让输入框看起来什么都没选中。
  const preparing = pending.map((item) => `<div class="attachment-chip document is-preparing" title="${escape(item.name)}"><div class="attachment-doc">${documentIcon}<div class="attachment-doc-text"><b>${escape(shortName(item.name))}</b><small>读取中…</small></div></div></div>`).join("");
  host.innerHTML = prepared + preparing;
  if (typeof syncComposerSendState === "function") syncComposerSendState();
}

function trackAttachmentPreview(url) {
  if (typeof url === "string" && url.startsWith("blob:")) attachmentPreviewUrls.add(url);
  return url;
}

function releaseAttachmentPreview(item) {
  const url = item?.previewUrl;
  if (typeof url !== "string" || !url.startsWith("blob:")) return;
  attachmentPreviewUrls.delete(url);
  URL.revokeObjectURL(url);
}

function releaseAttachmentPreviews(items) {
  for (const item of items) releaseAttachmentPreview(item);
}

/**
 * The live card uses the same blob URLs as the composer. Once a refresh has
 * replaced that card with the persisted log, the URLs have no reader left.
 * 实时卡片与输入框共用同一批 blob URL。刷新用持久化日志替换卡片后，这些 URL 已无读者。
 */
function releaseReplacedAttachmentPreviews(card, items) {
  if (card.isConnected) return;
  // A failed send can restore these same items to the composer; their URLs
  // still have a reader there.
  // 发送失败可能把这些条目恢复回输入框；它们的 URL 在那里仍有读者。
  if (items.some((item) => state.attachments.includes(item))) return;
  releaseAttachmentPreviews(items);
}

/**
 * A failed send puts the original attachments back in front of anything the
 * owner attached during the turn, never exceeding the attachment cap.
 * 发送失败时把原附件放回失败回合期间新加附件的前面，且绝不超过附件上限。
 */
function mergeRestoredAttachments(outgoing, current) {
  const room = Math.max(0, MAX_ATTACHMENTS - current.length);
  const restored = outgoing.filter((item) => !current.includes(item)).slice(0, room);
  return restored.length === 0 ? current : [...restored, ...current];
}

/**
 * A 4K photo decoded at full resolution for a 76 px chip costs tens of
 * megabytes and makes the next paint wait. Decode one 240 px JPEG instead;
 * the original File is still what the send reads, so the model keeps the
 * full-resolution bytes.
 * 4K 照片按原始分辨率解码到 76px chip 要花几十 MB，并拖慢下一次绘制。改为只解码一张
 * 240px JPEG；发送读的仍是原始 File，模型拿到的还是全分辨率字节。
 */
async function imagePreviewUrl(file) {
  const original = trackAttachmentPreview(URL.createObjectURL(file));
  if (typeof globalThis.createImageBitmap !== "function") return original;
  let bitmap;
  try {
    bitmap = await globalThis.createImageBitmap(file, { resizeWidth: ATTACHMENT_THUMBNAIL_SIZE, resizeQuality: "medium" });
  } catch {
    return original;
  }
  try {
    const scale = Math.min(1, ATTACHMENT_THUMBNAIL_SIZE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.82));
    if (!blob) return original;
    attachmentPreviewUrls.delete(original);
    URL.revokeObjectURL(original);
    return trackAttachmentPreview(URL.createObjectURL(blob));
  } catch {
    return original;
  } finally {
    bitmap.close?.();
  }
}

function readDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("读取附件失败。"));
    reader.readAsDataURL(file);
  });
}

function readText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("读取附件失败。"));
    reader.readAsText(file);
  });
}

function extensionOf(name) {
  const match = String(name ?? "").toLowerCase().match(/\.([a-z0-9]+)$/);
  return match?.[1] ?? "";
}

function isTextDocumentFile(file) {
  const extension = extensionOf(file.name);
  if (BINARY_DOCUMENT_MIME_BY_EXTENSION[extension] !== undefined) return false;
  // `.ts` is TypeScript and MPEG transport stream at the same time; macOS may
  // report the video type for a source file. The extension wins for that pair
  // so a source file is not handed to the video-frame decoder.
  // `.ts` 同时是 TypeScript 与 MPEG transport stream；macOS 可能把源码报成视频类型。
  // 对这对冲突让扩展名优先，避免把源码交给视频抽帧器。
  if (TEXT_EXTENSIONS.has(extension) && (file.type === "video/mp2t" || file.type === "application/x-typescript")) return true;
  if (file.type.length > 0) {
    return /^text\/[a-z0-9.+-]+$/.test(file.type)
      || /^application\/(json|xml|xhtml\+xml|javascript|x-javascript|sql|x-yaml|yaml|toml|x-httpd-php)$/.test(file.type);
  }
  return TEXT_EXTENSIONS.has(extension);
}

function documentMimeType(file) {
  if ((file.type.startsWith("text/") || /^application\/(json|xml|xhtml\+xml|javascript|x-javascript|sql|x-yaml|yaml|toml|x-httpd-php)$/.test(file.type)) && file.type.length > 0) return file.type;
  const extension = extensionOf(file.name);
  if (extension === "md" || extension === "markdown" || extension === "mdx") return "text/markdown";
  if (extension === "json" || extension === "jsonl" || extension === "ndjson") return "application/json";
  if (extension === "csv" || extension === "tsv") return "text/csv";
  return "text/plain";
}

function binaryDocumentKind(file) {
  const extension = extensionOf(file.name);
  const genericType = file.type.length === 0
    || file.type === "application/octet-stream"
    || file.type === "application/zip"
    || file.type === "application/x-zip-compressed";
  const canonical = BINARY_DOCUMENT_MIMES.get(String(file.type).toLowerCase());
  if (!genericType && canonical !== undefined) return canonical;
  const byExtension = BINARY_DOCUMENT_MIME_BY_EXTENSION[extension];
  if (byExtension === undefined) return undefined;
  return genericType || /^text\//.test(file.type) ? byExtension : undefined;
}

function looksBinaryText(text) {
  return /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(text);
}

/**
 * The native shell extracts a frame with AVFoundation for videos chosen through
 * its picker; that is ~150 ms instead of the WebView media pipeline's ~1.1 s.
 * Drag/drop, paste, a missing bridge or a failed extraction fall back to the
 * HTML video path below.
 * 原生外壳对通过其选择器选中的视频用 AVFoundation 抽帧，约 150ms，而 WebView 媒体管线约
 * 1.1s。拖放、粘贴、缺少桥接或抽取失败时，回退到下面的 HTML video 路径。
 */
async function nativeVideoFrame(file) {
  const native = typeof window === "object" ? window.CloneNative : undefined;
  if (typeof native?.videoFrame !== "function") return undefined;
  try {
    const dataUrl = await native.videoFrame(`${file.name}:${file.size}`);
    return typeof dataUrl === "string" && dataUrl.startsWith("data:image/") ? dataUrl : undefined;
  } catch {
    return undefined;
  }
}

async function videoFrame(file) {
  const native = await nativeVideoFrame(file);
  if (native !== undefined) {
    return { kind: "image", name: `${file.name}（视频帧）`, mimeType: "image/jpeg", data: native.slice(native.indexOf(",") + 1), previewUrl: native };
  }
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.src = url;
  try {
    await new Promise((resolve, reject) => {
      video.onloadeddata = resolve;
      video.onerror = () => reject(new Error("无法读取视频。"));
      video.load();
    });
    video.currentTime = Math.min(1, Math.max(0.05, (video.duration || 1) / 3));
    await new Promise((resolve, reject) => {
      video.onseeked = resolve;
      video.onerror = () => reject(new Error("无法提取视频画面。"));
    });
    const scale = Math.min(1, 1280 / Math.max(1, video.videoWidth));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
    const previewUrl = canvas.toDataURL("image/jpeg", 0.86);
    return { kind: "image", name: `${file.name}（视频帧）`, mimeType: "image/jpeg", data: previewUrl.split(",")[1], previewUrl };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Validates and prepares one selected file. Reads happen here, concurrently;
 * the capacity and shared-budget checks stay in input order in
 * `addAttachmentFilesNow`, where earlier results are already known.
 * 校验并准备一个选中的文件。读取在这里并发发生；容量与共享预算检查仍按输入顺序留在
 * `addAttachmentFilesNow` 中，那里已经知道前面结果的长度。
 */
async function prepareAttachment(file) {
  try {
    if (isTextDocumentFile(file)) {
      if (file.size > MAX_DOCUMENT_BYTES) return { rejected: `${file.name} 超过 2MB。` };
      const text = await readText(file);
      if (text.length === 0) return { rejected: `${file.name} 是空文件。` };
      if (text.length > MAX_DOCUMENT_CHARS) return { rejected: `${file.name} 超过 ${MAX_DOCUMENT_CHARS} 字符。` };
      if (looksBinaryText(text)) return { rejected: `${file.name} 看起来不是文本文件。` };
      return { item: { kind: "document", name: file.name, mimeType: documentMimeType(file), text, size: file.size } };
    }
    const binaryKind = binaryDocumentKind(file);
    if (binaryKind !== undefined) {
      if (file.size > MAX_BINARY_DOCUMENT_BYTES) return { rejected: `${file.name} 超过 10MB。` };
      // The chip only needs a name and size; the bytes are read in the
      // background after the chip exists.
      // chip 只需要名称与大小；字节在 chip 出现后于后台读取。
      return { item: { kind: "binary-document", name: file.name, mimeType: binaryKind, file, size: file.size } };
    }
    if (file.type.startsWith("video/")) return { item: await videoFrame(file) };
    if (/^image\/(png|jpeg|gif|webp)$/.test(file.type)) {
      if (file.size > MAX_ATTACHMENT_BYTES) return { rejected: `${file.name} 超过 5MB。` };
      return { item: { kind: "image", name: file.name, mimeType: file.type, file, previewUrl: await imagePreviewUrl(file), size: file.size } };
    }
    return { rejected: "只支持图片、视频、文本类文档、PDF、Office、OpenDocument、EPUB、RTF 与 EML。" };
  } catch (error) {
    return { rejected: error instanceof Error ? error.message : "附件读取失败。" };
  }
}

/**
 * Starts up to `limit` preparations ahead of the consumer and returns their
 * promises in input order. The returned `stop` callback prevents new work once the attachment
 * cap is reached; in-flight reads finish and are released by the caller.
 * 在消费者之前最多启动 `limit` 个准备任务，并按输入顺序返回它们的 Promise。达到附件
 * 上限后返回的 `stop` 回调阻止新任务；在途读取会完成，由调用方释放。
 */
function prefetchAttachments(files, limit) {
  const outcomes = new Array(files.length);
  let next = 0;
  let active = 0;
  let stopped = false;
  const pump = () => {
    while (!stopped && active < limit && next < files.length) {
      const index = next;
      next += 1;
      active += 1;
      outcomes[index] = Promise.resolve()
        .then(async () => {
          await takeAttachmentPrepareSlot();
          try {
            return stopped ? undefined : await prepareAttachment(files[index]);
          } finally {
            releaseAttachmentPrepareSlot();
          }
        })
        .catch((error) => ({ rejected: error instanceof Error ? error.message : "附件读取失败。" }))
        .finally(() => {
          active -= 1;
          pump();
        });
    }
  };
  pump();
  return { outcomes, stop: () => { stopped = true; } };
}

function beginAttachmentPlaceholders(files) {
  const batch = attachmentBatchSequence + 1;
  attachmentBatchSequence = batch;
  const slots = Math.max(0, MAX_ATTACHMENTS - state.attachments.length - state.attachmentsPending.length);
  state.attachmentsPending.push(...files.slice(0, slots).map((file, index) => ({ batch, index, name: file.name, size: file.size })));
  renderAttachments();
  return batch;
}

function resolveAttachmentPlaceholder(batch, index) {
  const before = state.attachmentsPending.length;
  state.attachmentsPending = state.attachmentsPending.filter((item) => !(item.batch === batch && item.index === index));
  if (state.attachmentsPending.length !== before) renderAttachments();
}

function endAttachmentPlaceholders(batch) {
  state.attachmentsPending = state.attachmentsPending.filter((item) => item.batch !== batch);
  renderAttachments();
}

async function addAttachmentFilesNow(files) {
  const list = Array.from(files);
  if (list.length === 0) return 0;
  if (state.attachments.length >= MAX_ATTACHMENTS) { announce(`最多添加 ${MAX_ATTACHMENTS} 个附件。`, true); return 0; }
  const batch = beginAttachmentPlaceholders(list);
  const prefetch = prefetchAttachments(list, ATTACHMENT_PREPARE_CONCURRENCY);
  const { outcomes } = prefetch;
  let added = 0;
  try {
    for (let index = 0; index < list.length; index += 1) {
      if (state.attachments.length >= MAX_ATTACHMENTS) { announce(`最多添加 ${MAX_ATTACHMENTS} 个附件。`, true); prefetch.stop(); break; }
      const outcome = await outcomes[index];
      resolveAttachmentPlaceholder(batch, index);
      if (outcome === undefined) continue;
      if (outcome.rejected !== undefined) { announce(outcome.rejected, true); continue; }
      // Another batch can finish while this one awaited; re-check before the
      // push so two overlapping selections cannot exceed the cap.
      // 另一个批次可能在本批次等待时完成；push 前再检查一次，避免两个重叠的选择超过上限。
      if (state.attachments.length >= MAX_ATTACHMENTS) { announce(`最多添加 ${MAX_ATTACHMENTS} 个附件。`, true); prefetch.stop(); break; }
      const item = outcome.item;
      if (item.kind === "document" && attachmentDocumentCharacters() + item.text.length > MAX_TOTAL_DOCUMENT_CHARS) {
        announce(`文档合计超过 ${MAX_TOTAL_DOCUMENT_CHARS} 字符。`, true);
        continue;
      }
      state.attachments.push(item);
      added += 1;
      prefetchAttachmentPayload(item);
      renderAttachments();
    }
  } finally {
    endAttachmentPlaceholders(batch);
    // A file prepared after the cap was reached is never shown; release its
    // preview URL instead of leaving a blob behind.
    // 达到上限后才准备好的文件不会显示；释放它的预览 URL，避免留下 blob。
    for (const outcome of outcomes) {
      Promise.resolve(outcome).then((result) => {
        if (result?.item !== undefined && !state.attachments.includes(result.item)) releaseAttachmentPreview(result.item);
      }).catch(() => undefined);
    }
  }
  renderAttachments();
  return added;
}

/**
 * Adds files as one tracked batch. The composer clears immediately; `createSession`
 * awaits the latest batch so a file can never land in the next message.
 * 把文件作为一条被跟踪的批次加入。输入框立即清空；`createSession` 会等待最新批次，
 * 文件因此不可能落到下一条消息里。
 */
function addAttachmentFiles(files) {
  state.attachmentsPreparing += 1;
  if (state.attachmentsPreparing === 1) state.attachmentsPreparingSince = performance.now();
  const work = addAttachmentFilesNow(files)
    .catch((error) => { announce(error instanceof Error ? error.message : "附件读取失败。", true); return 0; })
    .finally(() => {
      state.attachmentsPreparing = Math.max(0, state.attachmentsPreparing - 1);
      if (state.attachmentsPreparing === 0) state.attachmentsPreparingSince = 0;
    });
  attachmentBatch = attachmentBatch.then(() => work, () => work);
  return work;
}

/**
 * Encodes one attachment for the request. Images and binary documents are read
 * here, not at selection; `toBase64` avoids the intermediate data-URL string
 * where the runtime provides it.
 * 为请求编码一个附件。图片与二进制文档在这里读取，而不是在选择时；运行时提供
 * `toBase64` 时，省掉中间的 data URL 字符串。
 */
async function readAttachmentBase64(file) {
  if (typeof Uint8Array.prototype.toBase64 === "function") {
    try {
      return new Uint8Array(await file.arrayBuffer()).toBase64();
    } catch {
      // Fall through to FileReader on runtimes with a partial implementation.
      // 运行时的实现不完整时回退到 FileReader。
    }
  }
  const dataUrl = await readDataUrl(file);
  return dataUrl.slice(dataUrl.indexOf(",") + 1);
}

async function attachmentPayload(item) {
  try {
    if (item.kind === "document") return { kind: "document", name: item.name, mimeType: item.mimeType, text: item.text };
    if (item.kind === "binary-document") {
      return { kind: "document", name: item.name, mimeType: item.mimeType, data: await readAttachmentBase64(item.file) };
    }
    if (item.file !== undefined) return { kind: "image", mimeType: item.mimeType, data: await readAttachmentBase64(item.file) };
    return { kind: "image", mimeType: item.mimeType, data: item.data };
  } catch (error) {
    throw new Error(`${item.name || "附件"}：${error instanceof Error ? error.message : "读取失败"}`);
  }
}

/**
 * Starts encoding an accepted attachment in the background. The chip already
 * exists, so this read does not delay the click; a send that arrives before it
 * finishes simply awaits it. Keeping the promise on the item also means a
 * failed send restored for retry reuses the encoded bytes instead of rereading.
 * 在后台开始编码一个已接受的附件。chip 已经存在，这次读取不拖慢点击；在它完成前发送，
 * 只会等待它。Promise 留在条目上，因此失败后恢复重试也会复用已编码的字节，而不是重读。
 */
function prefetchAttachmentPayload(item) {
  item.payload ??= attachmentPayload(item).then(
    (attachment) => ({ ok: true, attachment }),
    (error) => {
      // A transient read failure must stay retryable; do not pin the rejection
      // to the item, or every later send fails without rereading the file.
      // 瞬时读取失败必须可以重试；不要把拒绝钉在条目上，否则之后每次发送都会失败而不重读文件。
      delete item.payload;
      return { ok: false, error: error instanceof Error ? error.message : "附件读取失败。" };
    },
  );
  return item.payload;
}

/** Encodes every attachment concurrently; success and failure are returned, not thrown. 并发编码全部附件；成功与失败以返回值表示。 */
async function attachmentsForRequest(items) {
  const settled = await Promise.all(items.map((item) => prefetchAttachmentPayload(item)));
  const failed = settled.find((result) => !result.ok);
  if (failed !== undefined) return { ok: false, error: failed.error };
  return { ok: true, attachments: settled.map((result) => result.attachment) };
}

/**
 * Rebuild File objects from the native clipboard reader. The page never passes
 * a path: the shell reads the pasteboard's own file URLs, and this helper only
 * turns the bytes it returned into the same File shape the attachment pipeline
 * already accepts.
 * 从原生剪贴板读取器重建 File。页面不传路径：外壳读取剪贴板自身的文件 URL，这里只把它
 * 返回的字节变成附件管线已经接受的同一种 File。
 */
function filesFromNativePayloads(payloads) {
  const files = [];
  for (const payload of Array.isArray(payloads) ? payloads : []) {
    if (typeof payload?.data !== "string" || typeof payload?.name !== "string" || payload.name.length === 0) continue;
    try {
      const binary = globalThis.atob(payload.data);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
      const file = new File([bytes], payload.name, { type: typeof payload.mimeType === "string" ? payload.mimeType : "" });
      file.clonePath = typeof payload.path === "string" ? payload.path : "";
      files.push(file);
    } catch {
      // A malformed payload is skipped; its path still falls back to text. 畸形载荷跳过；它的路径仍回退为文本。
    }
  }
  return files;
}

function clipboardAttachmentFiles(clipboardData, options = {}) {
  if (!clipboardData) return [];
  const preserve = options?.preserve instanceof Set ? options.preserve : undefined;
  const files = [];
  const add = (file) => {
    if (!file || !/^image\/(png|jpeg|gif|webp)$/.test(file.type)) return;
    const extension = file.type === "image/jpeg" ? "jpg" : file.type.split("/")[1];
    // A clipboard image gets a stable, visible screenshot name; a Finder file
    // whose path the paste handler already knows keeps its real name.
    // 剪贴板图片获得稳定、可见的截图名；粘贴处理器已经知道路径的 Finder 文件保留真实名称。
    const name = preserve?.has(file.name) ? file.name : `剪贴板截图-${files.length + 1}.${extension}`;
    files.push(new File([file], name, { type: file.type }));
  };

  for (let index = 0; index < (clipboardData.items?.length || 0); index += 1) {
    const item = clipboardData.items[index];
    if (item?.kind === "file" && item.type.startsWith("image/")) add(item.getAsFile());
  }
  if (files.length === 0) {
    for (let index = 0; index < (clipboardData.files?.length || 0); index += 1) add(clipboardData.files[index]);
  }
  return files;
}

/**
 * Every File on the clipboard, images and documents alike. The image-only
 * helper above keeps the screenshot path unchanged; this one exists because a
 * Finder copy of a .md/.pdf used to fall through to WebKit's default paste,
 * which inserts the bare file names and no content.
 * 剪贴板上的所有 File，图片与文档都算。上面的只收图片的助手保持截图路径不变；这一个存在
 * 是因为 Finder 复制的 .md/.pdf 以前会落到 WebKit 默认粘贴，只插入裸文件名、没有内容。
 */
function clipboardFileObjects(clipboardData) {
  if (!clipboardData) return [];
  const files = [];
  const add = (file) => {
    if (file && !files.includes(file)) files.push(file);
  };
  for (let index = 0; index < (clipboardData.items?.length || 0); index += 1) {
    const item = clipboardData.items[index];
    if (item?.kind === "file") add(item.getAsFile());
  }
  if (files.length === 0) {
    for (let index = 0; index < (clipboardData.files?.length || 0); index += 1) add(clipboardData.files[index]);
  }
  return files;
}

const IMAGE_PATH_PATTERN = /\.(?:png|jpe?g|gif|webp)$/i;

function basenameOfPath(path) {
  const parts = String(path).split("/");
  return parts[parts.length - 1] || String(path);
}

/**
 * The native shell publishes the file paths on the clipboard whenever the app
 * becomes active. Reading that cache synchronously is what lets the paste
 * handler call preventDefault before any await, so the browser never inserts
 * the bare names first.
 * 原生外壳在 App 激活时发布剪贴板中的文件路径。同步读取这份缓存，粘贴处理器才能在任何
 * await 之前调用 preventDefault，浏览器因此不会先把裸文件名插进去。
 */
function cachedClipboardFilePaths() {
  const cached = window.CloneNative?.clipboardFilePaths;
  return Array.isArray(cached) ? cached.filter((path) => typeof path === "string" && path.length > 0) : [];
}

function clearCachedClipboardFilePaths() {
  if (window.CloneNative) window.CloneNative.clipboardFilePaths = [];
}

async function refreshClipboardFilePaths() {
  if (typeof window.CloneNative?.filePathsForPaste !== "function") return;
  try {
    const paths = await window.CloneNative.filePathsForPaste();
    if (Array.isArray(paths)) window.CloneNative.clipboardFilePaths = paths.filter((path) => typeof path === "string" && path.length > 0);
  } catch {
    // The browser preview has no native bridge. 浏览器预览没有原生桥接。
  }
}

/**
 * Read the files currently on the native pasteboard as File objects. The shell
 * only reads the pasteboard's own URLs, so this cannot be turned into a generic
 * path reader from page JavaScript.
 * 把原生剪贴板当前的文件读成 File。外壳只读剪贴板自身的 URL，因此页面 JavaScript 无法
 * 把它变成通用的路径读取器。
 */
async function nativeClipboardFiles() {
  if (typeof window.CloneNative?.readClipboardFiles !== "function") return [];
  try {
    return filesFromNativePayloads(await window.CloneNative.readClipboardFiles());
  } catch {
    return [];
  }
}

/**
 * Insert text at the caret. execCommand keeps the native undo stack; the
 * setRangeText fallback still delivers the text where the owner was typing.
 * 在光标处插入文本。execCommand 保留原生撤销栈；setRangeText 回退仍把文本放在所有者打字的位置。
 */
function insertComposerText(text) {
  const query = $("query");
  if (query === null || text.length === 0) return;
  const start = query.selectionStart ?? query.value.length;
  const end = query.selectionEnd ?? start;
  const before = query.value.slice(0, start);
  const after = query.value.slice(end);
  const insertion = `${before.length > 0 && !/\s$/.test(before) ? "\n" : ""}${text}${after.length === 0 || !/^\s/.test(after) ? "\n" : ""}`;
  query.focus();
  query.setSelectionRange(start, end);
  let inserted = false;
  try {
    inserted = document.execCommand("insertText", false, insertion);
  } catch {
    inserted = false;
  }
  if (!inserted) {
    query.setRangeText(insertion, start, end, "end");
    query.dispatchEvent(new Event("input", { bubbles: true }));
  }
  resizeComposer();
}

function mergeVoiceText(before, transcript, after) {
  const prefix = before.length > 0 && !/\s$/.test(before) ? " " : "";
  const suffix = after.length > 0 && !/^\s/.test(after) ? " " : "";
  return `${prefix}${transcript}${suffix}`;
}

const voiceInput = {
  state: "idle",
  baseValue: "",
  start: 0,
  end: 0,
  transcript: "",
  onDevice: null,
  systemNoticeShown: false,
  autoSend: false,
  emptyDraft: false,
  submitting: false,
};

function setVoiceButtonState(state) {
  const button = $("voice-input");
  if (!button) return;
  button.classList.toggle("is-starting", state === "starting");
  button.classList.toggle("is-listening", state === "listening");
  button.classList.toggle("is-processing", state === "processing");
  button.setAttribute("aria-pressed", String(state === "starting" || state === "listening"));
  const label = state === "starting" || state === "listening"
    ? t("voice-stop")
    : state === "processing"
      ? t("voice-cancel")
      : t("voice-input");
  button.setAttribute("aria-label", label);
  button.title = state === "idle" ? t("voice-primary") : label;
}

function renderVoiceDraft(transcript) {
  const query = $("query");
  if (!(query instanceof HTMLTextAreaElement) || voiceInput.state === "idle") return;
  const before = voiceInput.baseValue.slice(0, voiceInput.start);
  const after = voiceInput.baseValue.slice(voiceInput.end);
  const insertion = mergeVoiceText(before, transcript, after);
  query.value = before + insertion + after;
  const caret = before.length + insertion.length;
  query.setSelectionRange(caret, caret);
  resizeComposer();
}

function cancelVoiceInput({ restore = true, announceMessage = false } = {}) {
  if (voiceInput.state === "idle") return;
  const query = $("query");
  if (restore && query instanceof HTMLTextAreaElement) {
    query.value = voiceInput.baseValue;
    query.setSelectionRange(voiceInput.start, voiceInput.end);
    resizeComposer();
  }
  voiceInput.state = "idle";
  voiceInput.transcript = "";
  voiceInput.autoSend = false;
  voiceInput.emptyDraft = false;
  voiceInput.submitting = false;
  setVoiceButtonState("idle");
  window.CloneNative?.cancelVoiceInput?.();
  if (announceMessage) announce(t("voice-cancelled"));
}

function stopVoiceInput() {
  if (voiceInput.state === "starting") {
    cancelVoiceInput({ restore: true });
    return;
  }
  if (voiceInput.state === "listening") {
    voiceInput.state = "processing";
    setVoiceButtonState("processing");
    window.CloneNative?.stopVoiceInput?.();
    return;
  }
  if (voiceInput.state === "processing") {
    cancelVoiceInput({ restore: true, announceMessage: true });
  }
}

function startVoiceInput() {
  const query = $("query");
  if (!(query instanceof HTMLTextAreaElement)) return;
  if (typeof window.CloneNative?.startVoiceInput !== "function") {
    announce(t("voice-unsupported"), true);
    return;
  }
  voiceInput.baseValue = query.value;
  voiceInput.start = query.selectionStart ?? query.value.length;
  voiceInput.end = query.selectionEnd ?? voiceInput.start;
  voiceInput.transcript = "";
  voiceInput.emptyDraft = query.value.trim().length === 0;
  voiceInput.autoSend = voiceInput.emptyDraft && (typeof state !== "object" || state?.simpleExperience?.voiceAutoSend !== false);
  voiceInput.submitting = false;
  voiceInput.state = "starting";
  setVoiceButtonState("starting");
  const locale = String(document.documentElement.lang || navigator.language || "zh-CN");
  window.CloneNative.startVoiceInput(locale);
}

function voiceErrorMessage(event) {
  const key = {
    "speech-permission-denied": "voice-permission-denied",
    "microphone-permission-denied": "voice-permission-denied",
    "speech-unavailable": "voice-unavailable",
    "audio-input-unavailable": "voice-unavailable",
    "audio-start-failed": "voice-unavailable",
    "recognition-failed": "voice-unavailable",
  }[event.code] || "voice-failed";
  const base = t(key);
  return event.detail ? `${base}（${event.detail}）` : base;
}

function handleVoiceEvent(event) {
  if (!event || typeof event !== "object") return;
  if (event.type === "state") {
    if (event.state === "listening") {
      voiceInput.state = "listening";
      voiceInput.onDevice = event.onDevice === true;
      setVoiceButtonState("listening");
      if (!voiceInput.onDevice && !voiceInput.systemNoticeShown) {
        voiceInput.systemNoticeShown = true;
        announce(t("voice-system-service"));
      }
    } else if (event.state === "processing") {
      voiceInput.state = "processing";
      setVoiceButtonState("processing");
    } else if (event.state === "idle") {
      if (voiceInput.state !== "idle") {
        voiceInput.state = "idle";
        setVoiceButtonState("idle");
      }
    } else if (event.state === "starting") {
      voiceInput.state = "starting";
      setVoiceButtonState("starting");
    }
    return;
  }
  if (event.type === "partial") {
    if (typeof event.text !== "string") return;
    voiceInput.transcript = event.text;
    if (voiceInput.state !== "idle") renderVoiceDraft(event.text);
    return;
  }
  if (event.type === "final") {
    const text = typeof event.text === "string" ? event.text.trim() : "";
    const query = $("query");
    const wasActive = voiceInput.state !== "idle";
    const shouldAutoSend = voiceInput.autoSend && voiceInput.emptyDraft && text.length > 0 && !voiceInput.submitting;
    voiceInput.autoSend = false;
    voiceInput.emptyDraft = false;
    voiceInput.submitting = false;
    voiceInput.state = "idle";
    voiceInput.transcript = "";
    setVoiceButtonState("idle");
    if (query instanceof HTMLTextAreaElement && wasActive) {
      if (text.length === 0) {
        query.value = voiceInput.baseValue;
        query.setSelectionRange(voiceInput.start, voiceInput.end);
        announce(t("voice-empty"), true);
      } else {
        const before = voiceInput.baseValue.slice(0, voiceInput.start);
        const after = voiceInput.baseValue.slice(voiceInput.end);
        const insertion = mergeVoiceText(before, text, after);
        query.value = before + insertion + after;
        const caret = before.length + insertion.length;
        query.setSelectionRange(caret, caret);
        query.dispatchEvent(new Event("input", { bubbles: true }));
      }
      resizeComposer();
      if (shouldAutoSend && (typeof state !== "object" || !state?.routing)) {
        const form = $("request-form");
        if (form && typeof form.requestSubmit === "function") {
          voiceInput.submitting = true;
          form.requestSubmit();
        }
      }
    }
    return;
  }
  if (event.type === "error") {
    voiceInput.state = "idle";
    voiceInput.transcript = "";
    voiceInput.autoSend = false;
    voiceInput.emptyDraft = false;
    voiceInput.submitting = false;
    setVoiceButtonState("idle");
    const query = $("query");
    if (query instanceof HTMLTextAreaElement) {
      query.value = voiceInput.baseValue;
      query.setSelectionRange(voiceInput.start, voiceInput.end);
      resizeComposer();
    }
    announce(voiceErrorMessage(event), true);
  }
}

const icon = (name) => typeof ui?.icon === "function"
  ? ui.icon(name)
  : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 6 9 17l-5-5"/></svg>`;
const escape = (value) => String(value ?? "").replace(/[&<>'"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[character]));
function plainPreview(value) {
  return String(value ?? "")
    .replace(/\s*\[attached documents: [\s\S]*\]\s*$/i, "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(\*|_)([^*_\n]+)\1/g, "$2")
    .replace(/\*\*|__/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
// A stale sidecar must not paint raw workbench keys. The HTML carries the
// Chinese defaults, but dynamic rows such as empty, error and health need the
// same fallback after a partial config response.
// 陈旧的 sidecar 不得画出原始工作台 key。HTML 带有中文默认值，但动态模板
//（空/错误/健康行）在配置响应不完整时也需要同一份回退。
const WORKBENCH_FALLBACK = {
  workbench: "工作台",
  "workbench-eyebrow": "起点",
  "workbench-heading": "工作台",
  "workbench-lead": "选一个起点，填入输入框后按发送。",
  "workbench-nav": "工作台导航",
  "workbench-tab-deliverables": "成果",
  "workbench-tab-starters": "起点",
  "workbench-tab-health": "运行状态",
  "workbench-search-label": "搜索成果",
  "workbench-search-placeholder": "按路径、任务或摘要搜索",
  "workbench-filter-label": "类型",
  "workbench-filter-all": "全部",
  "workbench-filter-document": "文档",
  "workbench-filter-image": "图片",
  "workbench-filter-video": "视频",
  "workbench-filter-page": "网页",
  "workbench-filter-code": "代码",
  "workbench-filter-data": "数据",
  "workbench-filter-archive": "归档",
  "workbench-filter-other": "其他",
  "workbench-refresh": "刷新",
  "workbench-loading": "正在读取工作台…",
  "workbench-error-title": "工作台暂时不可用",
  "workbench-error-body": "本地运行时没有返回工作台数据。检查设置与日志后重试；错误详情已写入通知。",
  "workbench-empty-title": "还没有可查看的成果",
  "workbench-empty-body": "完成一个会写入文件的任务后，产物会出现在这里；它来自 Journal 证据，不是另一份副本。",
  "workbench-empty-search": "没有匹配的成果。换个关键词或类型试试。",
  "workbench-preview-title": "预览",
  "workbench-preview-empty": "选择一个成果查看预览。",
  "workbench-preview-binary": "这个文件不能内联预览，可以在 Finder 中打开。",
  "workbench-preview-truncated": "预览已截断；完整文件仍在磁盘上。",
  "workbench-preview-missing": "这个成果已经不在磁盘上；Journal 仍保留它的来源记录。",
  "workbench-reveal": "在 Finder 中显示",
  "workbench-copy-path": "复制路径",
  "workbench-open-task": "打开任务",
  "workbench-copied": "路径已复制。",
  "workbench-reveal-unavailable": "当前界面不能打开 Finder；路径已复制。",
  "workbench-starter-fill": "已填入起点；确认后发送。",
  "workbench-starter-blocked": "这个起点还缺：{requirements}。先到设置里补齐。",
  "workbench-starter-safety": "边界",
  "workbench-starter-available": "可用",
  "workbench-starter-blocked-label": "缺少前置条件",
  "workbench-starter-empty": "还没有可用的起点。",
  "workbench-starter-use": "使用这个起点",
  "workbench-starter-requires": "需要",
  "workbench-starter-prerequisites": "使用起点前还缺：{requirements}",
  "workbench-starter-open-settings": "打开设置",
  "workbench-health-headline": "运行状态",
  "workbench-health-checks": "检查项",
  "workbench-health-ok": "正常",
  "workbench-health-degraded": "降级",
  "workbench-health-blocked": "阻塞",
  "workbench-health-unknown": "未知",
  "workbench-health-attention": "需要你处理",
  "workbench-health-approvals": "等待确认",
  "workbench-health-reviews": "等待复核",
  "workbench-health-questions": "等待回答",
  "workbench-health-active": "运行中的 Run",
  "workbench-health-schedules": "启用的定时",
  "workbench-health-open": "打开",
  "workbench-health-none": "没有需要你立即处理的事项。",
  "workbench-status": "更新于 {time}",
  "workbench-truncated": "显示前 {shown} 个，共 {total} 个",
  "workbench-count": "{count} 个成果",
  "workbench-size": "{size}",
  "workbench-modified": "修改于 {time}",
  "workbench-run": "Run {runId}",
  "workbench-produced-by": "由 {producer} 产出",
  "workbench-evidence-count": "{count} 条证据",
  "workbench-kind-document": "文档",
  "workbench-kind-image": "图片",
  "workbench-kind-video": "视频",
  "workbench-kind-page": "网页",
  "workbench-kind-code": "代码",
  "workbench-kind-data": "数据",
  "workbench-kind-archive": "归档",
  "workbench-kind-other": "其他",
  "workbench-category-research": "调研",
  "workbench-category-document": "文档",
  "workbench-category-code": "代码",
  "workbench-category-planning": "规划",
  "workbench-category-memory": "记忆",
  "workbench-category-automation": "自动化",
  "workbench-health-metric-journal": "Journal",
  "workbench-health-metric-first-token": "首字延迟",
  "workbench-health-metric-tokens": "Token 总量",
  "workbench-health-metric-cost": "网关成本",
  "workbench-health-metric-queue": "并发队列",
  "workbench-health-metric-recovery": "恢复成功率",
  "workbench-health-metric-runs": "已结束 Run",
  "workbench-health-metric-readiness": "产品就绪",
  "workbench-health-ready": "就绪",
  "outcome-heading": "最终成果",
  "outcome-count": "{count} 项",
  "outcome-untitled": "未命名成果",
  "outcome-kind-video": "演示视频",
  "outcome-kind-page": "网页",
  "outcome-kind-image": "图片",
  "outcome-kind-document": "文档",
  "outcome-kind-data": "数据",
  "outcome-kind-archive": "压缩包",
  "outcome-kind-other": "成果",
  "outcome-hint-video": "点击播放，直接看最终演示",
  "outcome-hint-page": "点击打开网页，查看最终效果",
  "outcome-hint-image": "点击查看图片效果",
  "outcome-hint-document": "点击查看文档效果",
  "outcome-hint-data": "点击查看整理好的数据",
  "outcome-hint-archive": "点击查看成果文件",
  "outcome-hint-other": "点击查看最终效果",
  "outcome-action-video": "播放演示视频",
  "outcome-action-page": "打开页面",
  "outcome-action-default": "查看最终效果",
  "outcome-loading": "正在显示结果效果…",
  "outcome-preview-error": "暂时无法显示这个结果效果。",
  "outcome-inline-unavailable": "此格式暂不支持直接预览，可在 Finder 中查看。",
  "outcome-video-large": "这个视频较大，点击后加载预览。",
  "outcome-load-video": "加载视频",
  "tool-timeline-title": "工具调用",
  "tool-timeline-count": "{count} 次",
  "tool-timeline-failed": "{count} 个失败",
  "tool-timeline-denied": "{count} 个被拒绝",
  "voice-input": "语音输入",
  "voice-stop": "停止语音输入",
  "voice-cancel": "取消语音输入",
  "voice-primary": "点一下说话",
  "voice-starting": "正在准备麦克风…",
  "voice-listening": "正在听，点一下结束",
  "voice-processing-label": "正在整理文字…",
  "composer-select-model": "选择模型",
  "composer-select-effort": "选择强度",
  "effort-level-persistent": "持久",
};
const t = (key) => (state.strings && state.strings[key]) || WORKBENCH_FALLBACK[key] || key;
const SIDEBAR_NAV_SECTIONS = [
  ["schedule-open", "schedules"],
  ["workbench-open", "workbench"],
  ["nav-agent", "agents"],
  ["nav-memory", "memory"],
  ["nav-settings", "settings"],
];
function sidebarNavigationSection() {
  const isOpen = (id) => $(id)?.getAttribute("aria-hidden") === "false";
  if (isOpen("settings-modal")) {
    if (state.settingsSection === "agents") return "agents";
    if (state.settingsSection === "memory") return "memory";
    return "settings";
  }
  if (isOpen("workbench-modal")) return "workbench";
  if (isOpen("schedule-modal")) return "schedules";
  return "conversation";
}
function refreshSidebarNav() {
  const current = sidebarNavigationSection();
  for (const [id, section] of SIDEBAR_NAV_SECTIONS) {
    const item = $(id);
    if (!item) continue;
    const active = section === current;
    item.classList.toggle("is-active", active);
    if (active) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  }
}
function notifyDesktopNavigation(section) {
  try {
    window.webkit?.messageHandlers?.cloneNavigation?.postMessage(section);
  } catch {
    // Browser previews do not have the native navigation bridge.
    // 浏览器预览没有原生导航桥接。
  }
  refreshSidebarNav();
}
const time = (value) => new Intl.DateTimeFormat(state.locale || "zh-CN", { hour: "2-digit", minute: "2-digit" }).format(new Date(value));
const day = (value) => new Intl.DateTimeFormat(state.locale || "zh-CN", { month: "long", day: "numeric", weekday: "short" }).format(new Date(value));
function applyChrome(locale, strings) {
  const next = strings || {};
  const nextLocale = locale || "zh-CN";
  const changed = state.locale !== nextLocale || JSON.stringify(state.strings) !== JSON.stringify(next);
  // The 3-second refresh calls this with the same config every time. Rewriting
  // every [data-i18n] node when nothing changed invalidates layout under a
  // click, so leave the DOM alone.
  // 3 秒刷新每次都带同一份配置调用这里。没有变化时重写每个 [data-i18n] 节点会在点击
  // 之下让布局失效，因此不要碰 DOM。
  if (!changed) return;
  state.locale = nextLocale;
  state.strings = next;
  document.documentElement.lang = state.locale;
  document.title = t("title");
  document.querySelectorAll("[data-i18n]").forEach((node) => {
    const key = node.getAttribute("data-i18n");
    if (!key) return;
    const attr = node.getAttribute("data-i18n-attr");
    const value = t(key);
    // A stale sidecar or a partial locale table must not paint raw keys such as
    // "workbench-heading". The HTML already carries the Chinese default, so
    // keep it when the table has no entry for this key.
    // 陈旧的 sidecar 或不完整的语言表不得画出 "workbench-heading" 这类原始 key。
    // HTML 已经带有中文默认值；语言表没有该条目时保留它。
    if (value === key) return;
    if (attr) node.setAttribute(attr, value);
    else node.textContent = value;
  });
  syncComposerHint();
  renderContextTrigger();
  if (state.contextPopoverOpen) renderContextPopover();
  const attachButton = $("attach");
  if (attachButton) {
    attachButton.setAttribute("title", state.locale === "en"
      ? "Add images, videos, or documents · Paste screenshots · Drop files to attach"
      : "添加图片、视频或文档 · 截图可粘贴 · 文件可拖入");
  }
  const query = $("query");
  if (query) query.setAttribute("aria-label", t("query-label"));
  const marketSearch = $("tools-market-search");
  if (marketSearch) marketSearch.setAttribute("aria-label", t("tools-market-search-label"));
  const localeSelect = $("config-locale");
  if (localeSelect && document.activeElement !== localeSelect) localeSelect.value = state.locale;
  state.signatures = {};
  // The picker labels are localized now; rebuild the option text for the new
  // language without touching a focused select's selection.
  // 选择器的标签现在已本地化；为新语言重建选项文本，同时不动正在聚焦的选择器的选中值。
  renderComposerChoice();
  setVoiceButtonState(voiceInput.state);
  // Marketplace cards and a detail page carry registry text in the chosen
  // language; rebuild them rather than leaving a half-translated page.
  // 市场卡片与详情页带有所选语言的清单文本；重建它们，避免留下半翻译的页面。
  if (state.toolsCatalog) renderToolsCatalog(state.toolsCatalog);
  if (state.toolsStack.length > 0) renderToolsDetail();
}

/**
 * Apply the owner's appearance choice. `system` follows the OS and is the
 * default; the explicit choices exist for screenshots, low-light work, and
 * contrast debugging.
 * 应用所有者的外观选择。`system` 跟随系统且为默认；显式选择用于截图、低光工作与对比度调试。
 */
function applyTheme(theme, { persist = true } = {}) {
  const next = ["system", "light", "dark"].includes(theme) ? theme : "system";
  state.theme = next;
  const resolved = next === "system"
    ? (window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light")
    : next;
  document.documentElement.dataset.theme = resolved;
  document.documentElement.dataset.themePreference = next;
  const themeColor = document.querySelector('meta[name="theme-color"]');
  if (themeColor) {
    const canvas = typeof window.getComputedStyle === "function"
      ? window.getComputedStyle(document.documentElement).getPropertyValue("--qw-canvas").trim()
      : "";
    if (canvas) themeColor.setAttribute("content", canvas);
  }
  if (persist) localStorage.setItem("clone-ai:theme", next);
  const select = $("config-theme");
  if (select && select.value !== next) select.value = next;
}

function initTheme() {
  applyTheme(localStorage.getItem("clone-ai:theme") || "light", { persist: false });
  const media = window.matchMedia?.("(prefers-color-scheme: dark)");
  media?.addEventListener?.("change", () => {
    if (state.theme === "system") applyTheme("system", { persist: false });
  });
}

/**
 * Overlay focus isolation. Blocking dialogs inert the whole shell; top-level
 * pages only inert the covered workspace so the sidebar stays usable.
 * 浮层焦点隔离。阻断式对话框隔离整个外壳；顶层页面只隔离被覆盖的工作区，侧栏保持可用。
 */
function setModalInert(active) {
  const isOpen = (id) => $(id)?.getAttribute("aria-hidden") === "false";
  const blocking = ["confirm-modal", "command-palette"].some(isOpen);
  const page = ["settings-modal", "schedule-modal", "workbench-modal"].some(isOpen);
  const anyOpen = blocking || page || active;
  const shell = document.querySelector(".app-shell");
  if (shell instanceof HTMLElement) shell.inert = blocking;
  for (const selector of [".workspace", ".workbench", ".skip-link"]) {
    const region = document.querySelector(selector);
    if (region instanceof HTMLElement) region.inert = anyOpen;
  }
  document.body.classList.toggle("modal-open", anyOpen);
}

function focusableElements(root) {
  if (!(root instanceof HTMLElement)) return [];
  const selector = "button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])";
  const candidates = [...root.querySelectorAll(selector)];
  if (typeof root.matches === "function" && root.matches(selector)) candidates.unshift(root);
  return candidates
    .filter((element) => element instanceof HTMLElement
      && !element.hidden
      && !(("disabled" in element) && element.disabled === true)
      && element.getAttribute("aria-hidden") !== "true"
      && element.closest("[hidden], [inert]") === null
      && element.tabIndex !== -1
      && (typeof element.getClientRects !== "function" || element.getClientRects().length > 0)
      && (typeof getComputedStyle !== "function" || getComputedStyle(element).visibility !== "hidden"));
}

function trapTabKey(event, root) {
  if (event.key !== "Tab") return false;
  const roots = Array.isArray(root) ? root : [root];
  const rootElements = roots.filter((candidate) => candidate instanceof HTMLElement);
  const focusable = rootElements.flatMap((candidate) => focusableElements(candidate));
  if (focusable.length === 0) return false;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = document.activeElement;
  const activeInside = active instanceof HTMLElement && rootElements.some((candidate) => candidate.contains(active));
  if (!(active instanceof HTMLElement) || rootElements.length === 0 || !activeInside) {
    event.preventDefault();
    (event.shiftKey ? last : first)?.focus();
    return true;
  }
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
    return true;
  }
  if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
    return true;
  }
  return false;
}

document.addEventListener("keydown", (event) => {
  if (event.defaultPrevented || event.key !== "Tab") return;
  if ($("confirm-modal")?.getAttribute("aria-hidden") === "false") return;
  if (state.commandPaletteOpen) {
    trapTabKey(event, document.querySelector(".command-palette__dialog"));
    return;
  }
  const pageModal = $("workbench-modal")?.getAttribute("aria-hidden") === "false"
    ? document.querySelector(".workbench-dialog")
    : $("settings-modal")?.getAttribute("aria-hidden") === "false"
      ? document.querySelector(".settings-dialog")
      : $("schedule-modal")?.getAttribute("aria-hidden") === "false"
        ? document.querySelector(".schedule-dialog")
        : null;
  if (pageModal instanceof HTMLElement) {
    const sidebar = document.querySelector(".sidebar");
    const resizer = $("sidebar-resizer");
    const scope = [sidebar, resizer, pageModal].filter((candidate) => candidate instanceof HTMLElement);
    trapTabKey(event, scope.length > 0 ? scope : pageModal);
  }
}, true);

function isEditableTarget(target) {
  return target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
}

const api = async (path, options = {}) => {
  const headers = new Headers(options.headers);
  if (window.CLONE_AI_TOKEN) headers.set("x-clone-ai-token", window.CLONE_AI_TOKEN);
  const response = await fetch(path, { ...options, headers });
  const body = response.status === 204 ? {} : await response.json();
  if (!response.ok) {
    const error = new Error(body.error || t("local-request-failed"));
    if (typeof body.code === "string") error.code = body.code;
    error.status = response.status;
    throw error;
  }
  return body;
};
const SIDEBAR_MIN = 220;
const SIDEBAR_MAX = 520;
let sidebarResizeActive = false;
function applySidebarWidth(value, persist = true) { const max = Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, window.innerWidth - 400)); const width = Math.round(Math.max(SIDEBAR_MIN, Math.min(max, value))); document.documentElement.style.setProperty("--sidebar-width", `${width}px`); document.querySelector(".app-shell").style.setProperty("--sidebar-width", `${width}px`); const handle = $("sidebar-resizer"); handle.setAttribute("aria-valuenow", String(width)); if (persist) localStorage.setItem("clone-ai:sidebar-width", String(width)); }
function restoreSidebarWidth() { const stored = localStorage.getItem("clone-ai:sidebar-width"); const saved = stored === null || stored === "" ? NaN : Number(stored); applySidebarWidth(Number.isFinite(saved) ? saved : 248, false); }
// Evidence kinds the runtime records, in the owner's language. 运行时记录的证据类型，用所有者的语言。
const EVIDENCE_KIND = { artifact: "产物", observation: "观察", tool_result: "工具结果", receipt: "回执", test: "测试" };
const statusMeta = (status) => {
  if (status === "waiting_approval") return { label: t("status-waiting"), className: "waiting", dot: "owner" };
  if (status === "waiting_review") return { label: t("status-review"), className: "waiting", dot: "owner" };
  if (status === "completed") return { label: t("status-completed"), className: "completed", dot: "completed" };
  if (status === "cancelled" || status === "interrupted") return { label: t("paused"), className: "waiting", dot: "" };
  if (status === "failed") return { label: t("status-needs-attention"), className: "needs-attention", dot: "needs-attention" };
  return { label: t("status-running"), className: "running", dot: "running" };
};
function announce(message, error = false) { const node = $("notice"); node.textContent = message; node.className = `notice visible${error ? " error" : ""}`; clearTimeout(node.timer); node.timer = setTimeout(() => node.className = "notice", 3200); }
/**
 * Mark a control busy without disabling it. A disabled button swallows the
 * click, so an owner who clicks again sees nothing; the busy mark refuses the
 * second action with a visible message instead, and the control stays live.
 * 标记控件忙碌但不把它禁用。禁用按钮会吞掉点击，所有者再点一次什么都看不到；
 * 忙碌标记改为用可见提示拒绝第二次操作，控件保持可用。
 */
function beginBusy(button) {
  if (button === null || button === undefined) return true;
  if (button.dataset.busy === "1") return false;
  button.dataset.busy = "1";
  button.setAttribute("aria-busy", "true");
  return true;
}
function endBusy(button) {
  if (button === null || button === undefined) return;
  delete button.dataset.busy;
  button.removeAttribute("aria-busy");
}
function mintConversationId() {
  // A readable prefix keeps a task id distinguishable from a run UUID in logs;
  // the server decides conversation-versus-run from the ledger, not from the name.
  // 可读的前缀让任务 id 在日志里能与 Run UUID 区分；服务端靠台账而不是名字判断它是对话还是 Run。
  const suffix = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `conversation-${suffix}`;
}
const sessionTime = (session) => Date.parse(session.updatedAt) || 0;
function sessionMenuGroups(session, unread = false) {
  if (session?.kind !== "conversation") {
    return [[{
      action: "delete",
      label: t("session-hide-task"),
      key: "A",
      icon: "archive",
      danger: true,
    }]];
  }
  return [
    [
      { action: "pin", label: t(session.pinned === true ? "session-unpin" : "session-pin"), key: "P", icon: "pin" },
      { action: "rename", label: t("session-rename"), key: "R", icon: "edit" },
      {
        action: "copy",
        label: t("session-copy"),
        key: "C",
        icon: "copy",
        submenu: [
          { action: "copy-markdown", label: t("session-copy-markdown"), key: "M", icon: "filetext" },
          { action: "copy-last-reply", label: t("session-copy-last-reply"), key: "L", icon: "message" },
          { action: "copy-id", label: t("session-copy-id"), key: "I", icon: "link" },
        ],
      },
      { action: "unread", label: t(unread ? "session-mark-read" : "session-mark-unread"), key: "U", icon: "mail" },
    ],
    [
      {
        action: "fork",
        label: t("session-fork"),
        key: "F",
        icon: "branch",
        submenu: [
          { action: "fork-latest", label: t("session-fork-latest"), key: "F", icon: "branch" },
          { action: "fork-first", label: t("session-fork-first"), key: "S", icon: "branch" },
        ],
      },
    ],
    [
      { action: "delete", label: t("session-hide-conversation"), key: "A", icon: "archive", danger: true },
    ],
  ];
}
function sessionMenuItems(session, unread = false) {
  return sessionMenuGroups(session, unread).flatMap((group) => group);
}
function sessionMarkup(session, options = {}) {
  const status = statusMeta(session.status);
  // Waiting for the owner is a state, not a footnote: a task that needs a
  // decision says so in the row, not only in its title.
  // 等待所有者是一种状态，不是脚注：需要决定的任务在行内明说，而不只写在标题里。
  const pendingQuestion = session.kind === "conversation"
    && (state.dashboard?.questions || []).some((question) => question.conversationId === session.id);
  const flag = session.status === "waiting_approval"
    ? `<span class="session-flag session-flag-approval">${escape(t("session-flag-approval"))}</span>`
    : session.status === "waiting_review"
      ? `<span class="session-flag session-flag-review">${escape(t("session-flag-review"))}</span>`
      : pendingQuestion
        ? `<span class="session-flag session-flag-question">${escape(t("session-flag-question"))}</span>`
        : "";
  const needs = session.status === "waiting_approval" || session.status === "waiting_review" || pendingQuestion;
  const conversation = session.kind === "conversation";
  const pinned = conversation && session.pinned === true;
  const unread = conversation && typeof state.unreadSessions?.has === "function" && state.unreadSessions.has(session.id);
  const classes = `session-item${needs ? " is-attention" : ""}${conversation ? " is-conversation" : ""}${pinned ? " is-pinned" : ""}${unread ? " is-unread" : ""}`;
  const deleteLabel = conversation ? "隐藏这个对话" : "隐藏这条任务";
  const deleteControl = `<button class="session-delete" type="button" data-delete-session="${escape(session.id)}" aria-label="${deleteLabel}">×</button>`;
  const title = plainPreview(session.title) || (conversation ? "附件对话" : "未命名任务");
  // The sidebar shows only the topic title. A waiting task's parent conversation
  // stays available as the button's tooltip and accessible name instead of a
  // second line that makes every row taller.
  // 侧栏只显示主题标题。等待中任务的所属对话放进按钮的提示与无障碍名称，
  // 不再用第二行把每一行撑高。
  const context = options.context ? plainPreview(options.context) : "";
  const label = context ? `所属对话 · ${context} · ${title}` : title;
  const pinnedMark = pinned
    ? `<span class="session-pin-mark" aria-hidden="true">${typeof icon === "function" ? icon("pin") : ""}</span>`
    : "";
  const unreadMark = unread ? `<span class="session-unread-dot" aria-hidden="true"></span>` : "";
  const editing = state.sessionTitleEditor?.origin === "sidebar" && state.sessionTitleEditor?.id === session.id;
  if (editing) {
    return `<div class="${classes}" data-session-row="${escape(session.id)}"><div class="session session-editing"><span class="status-dot ${status.dot}"></span><span class="session-title-edit-wrap"><input class="session-title-input" data-session-title-input="${escape(session.id)}" type="text" maxlength="80" value="${escape(title)}" aria-label="${escape(t("session-title-label"))}" autocomplete="off" spellcheck="false" />${pinnedMark}</span></div>${deleteControl}</div>`;
  }
  return `<div class="${classes}" data-session-row="${escape(session.id)}"><button class="session" type="button" data-session="${escape(session.id)}" aria-current="${String(session.id === state.selectedId)}" aria-haspopup="menu" title="${escape(label)}" aria-label="${escape(label)}"><span class="status-dot ${status.dot}"></span><span class="session-copy"><span class="session-title-row"><span class="session-title">${escape(title)}</span>${unreadMark}${pinnedMark}${flag}</span></span></button>${deleteControl}</div>`;
}
function renderSessions(rawSessions) {
  // The sidebar lists conversations and nothing else. The Runs a turn
  // dispatched are read in 设置 → 审计与轨迹: nesting them here turned the
  // sidebar into a process log, and two runs with similar titles were
  // indistinguishable. A task waiting for the owner is the one exception — it
  // is promoted into 需要你处理, because a decision that is invisible is a
  // decision missed. Conversations are ordered by recency, except owner-pinned
  // chats which form an explicit 已置顶 group.
  // 侧栏只列对话，别的都不列。回合派发的 Run 在 设置 → 审计与轨迹 里读：把它们嵌套在这里
  // 会让侧栏变成过程日志，两条标题相近的 Run 无法区分。唯一例外是等待所有者决定的任务——
  // 它被提升到 需要你处理，因为看不见的决定等于漏掉的决定。除所有者手动置顶的 已置顶 分组外，
  // 对话按最近活跃排序，不会恢复旧的自动主对话固定行。
  const conversations = rawSessions.filter((session) => session.kind === "conversation");
  const tasks = rawSessions.filter((session) => session.kind !== "conversation");
  const conversationById = new Map(conversations.map((session) => [session.id, session]));
  const needsOwner = (session) => session.status === "waiting_approval" || session.status === "waiting_review";
  const byTime = (left, right) => sessionTime(right) - sessionTime(left);
  const waitingTasks = tasks.filter(needsOwner).sort(byTime);
  const parentLabel = (task) => {
    const parent = task.parentId === undefined ? undefined : conversationById.get(task.parentId);
    return parent ? shortName(plainPreview(parent.title), 24) : t("session-group-auto");
  };
  const ordered = [...conversations].sort((left, right) => {
    const pinnedOrder = Number(right.pinned === true) - Number(left.pinned === true);
    return pinnedOrder !== 0 ? pinnedOrder : byTime(left, right);
  });
  // Count what the owner can see: conversations plus the decisions waiting for
  // them. A dispatched run that needs nothing from the owner is not a row.
  // 计数是所有者能看到的东西：对话加上等待他决定的任务。不需要所有者做任何事的派发 Run
  // 不是一行。
  const total = ordered.length + waitingTasks.length;
  const signature = JSON.stringify([
    state.selectedId,
    [state.sessionTitleEditor?.id ?? null, state.sessionTitleEditor?.origin ?? null],
    state.unreadSessions ? [...state.unreadSessions].sort() : [],
    (state.dashboard?.questions || [])
      .map((question) => question.conversationId)
      .filter((id) => typeof id === "string" && id.length > 0)
      .sort(),
    rawSessions.map((session) => [
      session.id, session.title, session.status,
      session.updatedAt, session.kind, session.parentId, session.pinned === true,
    ]),
  ]);
  if (state.signatures.sessions === signature) return;
  state.signatures.sessions = signature;
  $("session-count").textContent = String(total);
  if (!total) {
    $("session-list").innerHTML = `<div class="empty-sessions">${t("empty-sessions").replace("\n", "<br/>")}</div>`;
    return;
  }
  const waitingBlock = waitingTasks.length
    ? `<div class="session-group session-group-needs">${escape(t("needs-you"))} · ${waitingTasks.length}</div>${waitingTasks.map((task) => sessionMarkup(task, { context: parentLabel(task) })).join("")}`
    : "";
  const todayKey = new Date().toDateString();
  const pinnedConversations = ordered.filter((session) => session.pinned === true);
  const unpinnedConversations = ordered.filter((session) => session.pinned !== true);
  const today = unpinnedConversations.filter((session) => new Date(sessionTime(session)).toDateString() === todayKey);
  const earlier = unpinnedConversations.filter((session) => new Date(sessionTime(session)).toDateString() !== todayKey);
  const pinnedBlock = pinnedConversations.length ? `<div class="session-group session-group-pinned">${escape(t("pinned-sessions"))}</div>${pinnedConversations.map((session) => sessionMarkup(session)).join("")}` : "";
  const todayBlock = today.length ? `<div class="session-group">${t("today")}</div>${today.map((session) => sessionMarkup(session)).join("")}` : "";
  const earlierBlock = earlier.length ? `<div class="session-group">${t("earlier")}</div>${earlier.map((session) => sessionMarkup(session)).join("")}` : "";
  $("session-list").innerHTML = `${waitingBlock}${pinnedBlock}${todayBlock}${earlierBlock}`;
  if (state.sessionTitleEditor?.origin === "sidebar" && typeof requestAnimationFrame === "function") {
    const editingId = state.sessionTitleEditor.id;
    requestAnimationFrame(() => {
      const input = [...document.querySelectorAll("[data-session-title-input]")]
        .find((node) => node.dataset.sessionTitleInput === editingId);
      if (input instanceof HTMLInputElement && document.activeElement !== input) {
        input.focus();
        input.select();
      }
    });
  }
}
function renderSchedules(schedules, occurrences = [], reportDeliveries = [], reportError = false) {
  state.schedules = schedules;
  const signature = JSON.stringify([schedules, occurrences, reportDeliveries, reportError]);
  if (state.signatures.schedules === signature) return;
  state.signatures.schedules = signature;
  $("schedule-count").textContent = String(schedules.filter((schedule) => schedule.enabled).length);
  const rows = schedules.length ? schedules.map((schedule) => `<div class="schedule-row"><div><b>${escape(schedule.query)}</b><span>${escape(schedule.description)} · ${schedule.enabled ? t("enabled") : t("paused")}</span></div><button class="schedule-toggle" type="button" data-schedule-toggle="${escape(schedule.id)}" data-schedule-enabled="${String(!schedule.enabled)}">${schedule.enabled ? t("pause") : t("enable")}</button></div>`).join("") : `<div class="schedule-empty">${t("empty-schedules").replace("\n", "<br/>")}</div>`;
  const warnings = occurrences.map((item) => `<div class="schedule-row"><div><b>${escape(item.schedule.query)}</b><span>${escape(t("schedule-unknown"))}</span></div><div><button class="schedule-toggle" type="button" data-schedule-occurrence="${escape(item.id)}" data-resolution="retry">${escape(t("schedule-retry"))}</button><button class="schedule-toggle" type="button" data-schedule-occurrence="${escape(item.id)}" data-resolution="dismiss">${escape(t("schedule-dismiss"))}</button></div></div>`).join("");
  const reportWarnings = reportDeliveries.map((item) => `<div class="schedule-row"><div><b>${escape(t("report-unknown-title"))}</b><span>${escape(item.day)} · ${escape(t("report-unknown"))}</span></div><div><button class="schedule-toggle" type="button" data-report-day="${escape(item.day)}" data-resolution="retry">${escape(t("schedule-retry"))}</button><button class="schedule-toggle" type="button" data-report-day="${escape(item.day)}" data-resolution="dismiss">${escape(t("schedule-dismiss"))}</button></div></div>`).join("");
  const reportFailure = reportError ? `<div class="schedule-row"><div><b>${escape(t("report-state-error-title"))}</b><span>${escape(t("report-state-error"))}</span></div></div>` : "";
  $("schedule-list").innerHTML = rows + warnings + reportWarnings + reportFailure;
}

function workbenchDeliverables() {
  return Array.isArray(state.workbench?.deliverables?.items) ? state.workbench.deliverables.items : [];
}

function deliverableDisplayKind(item) {
  if (item?.kind === "code") {
    const extension = String(item.extension || String(item.path || "").split(".").pop() || "").toLowerCase();
    if (["html", "htm", "xhtml"].includes(extension)) return "page";
  }
  return String(item?.kind || "other");
}

function outcomeKindFor(item) {
  if (!item || item.exists === false) return "";
  const rawKind = String(item.kind || "");
  if (rawKind === "code") return deliverableDisplayKind(item) === "page" ? "page" : "";
  if (["document", "image", "video", "data", "archive", "other"].includes(rawKind)) return rawKind;
  return "";
}

function visibleOutcomes(session) {
  const source = Array.isArray(session?.deliverables) ? session.deliverables : [];
  const entries = [];
  for (const item of source) {
    const kind = outcomeKindFor(item);
    if (kind === "") continue;
    entries.push({ item, kind });
    if (entries.length >= 6) break;
  }
  return entries;
}

function outcomeFingerprint(item) {
  return [String(item?.id || ""), String(item?.path || ""), String(item?.modifiedAt ?? ""), String(item?.sizeBytes ?? ""), item?.exists === false ? "0" : "1"].join("|");
}

function outcomePreviewRecord(item, previews) {
  const cache = previews ?? (typeof state !== "undefined" ? state.outcomePreviews : undefined);
  if (cache === undefined || cache === null || typeof cache.get !== "function") return undefined;
  const record = cache.get(String(item?.id || ""));
  if (record === undefined || record === null) return undefined;
  return record.fingerprint === outcomeFingerprint(item) ? record : undefined;
}

function outcomePreviewActionsMarkup(item, kind, record) {
  const preview = record?.preview;
  if (!preview || preview.error || typeof preview.absolutePath !== "string" || preview.absolutePath.length === 0) return "";
  return `<div class="outcome-result-actions"><button class="outcome-reveal" type="button" data-outcome-reveal="${escape(item.id)}">${escape(t("workbench-reveal"))}</button></div>`;
}

function outcomePreviewBodyMarkup(item, kind, record) {
  const title = item.title || t("outcome-untitled");
  if (record === undefined) {
    if (kind === "video" && Number(item.sizeBytes) > 8 * 1024 * 1024) {
      return `<div class="outcome-inline-note outcome-inline-note--media"><span>${escape(t("outcome-video-large"))}</span><button class="outcome-load" type="button" data-outcome-load="${escape(item.id)}">${escape(t("outcome-load-video"))}</button></div>`;
    }
    return `<div class="outcome-inline-loading" role="status"><span class="outcome-loading-dot" aria-hidden="true"></span>${escape(t("outcome-loading"))}</div>`;
  }
  const preview = record.preview;
  if (!preview || preview.error) return `<p class="outcome-inline-note">${escape(t("outcome-preview-error"))}</p>`;
  const mimeType = String(preview.mimeType || "");
  if (typeof preview.dataUrl === "string" && preview.dataUrl.length > 0) {
    if (kind === "video" || mimeType.startsWith("video/")) {
      return `<video class="outcome-inline-video" controls playsinline preload="metadata" src="${escape(preview.dataUrl)}"></video>`;
    }
    return `<img class="outcome-inline-image" src="${escape(preview.dataUrl)}" alt="${escape(title)}"/>`;
  }
  if (kind === "page" && typeof preview.text === "string") {
    return `<iframe class="outcome-inline-page" sandbox="allow-scripts" referrerpolicy="no-referrer" title="${escape(title)}" srcdoc="${escape(preview.text)}"></iframe>${preview.truncated ? `<p class="outcome-inline-note">${escape(t("workbench-preview-truncated"))}</p>` : ""}`;
  }
  if (typeof preview.text === "string") {
    const markdown = mimeType === "text/markdown" || /\.(md|markdown|mdx)$/i.test(String(item.path || ""));
    const body = markdown
      ? `<div class="outcome-inline-document clone-text">${richText(preview.text)}</div>`
      : `<pre class="outcome-inline-text">${escape(preview.text)}</pre>`;
    return `${body}${preview.truncated ? `<p class="outcome-inline-note">${escape(t("workbench-preview-truncated"))}</p>` : ""}`;
  }
  return `<p class="outcome-inline-note">${escape(t("outcome-inline-unavailable"))}</p>`;
}

function outcomePreviewRegionMarkup(item, kind, previews) {
  const record = outcomePreviewRecord(item, previews);
  return `${outcomePreviewBodyMarkup(item, kind, record)}${outcomePreviewActionsMarkup(item, kind, record)}`;
}

function outcomeCards(session, previews) {
  const entries = visibleOutcomes(session);
  if (entries.length === 0) return "";
  const rows = entries.map(({ item, kind }) => {
    const kindLabel = t(`outcome-kind-${kind}`);
    const title = item.title || t("outcome-untitled");
    return `<article class="outcome-result outcome-result--${escape(kind)}" data-outcome-id="${escape(item.id)}" data-outcome-kind="${escape(kind)}"><header class="outcome-result-head"><span class="outcome-kind">${escape(kindLabel)}</span><b class="outcome-result-title">${escape(title)}</b></header><div class="outcome-result-body" data-outcome-preview="${escape(item.id)}">${outcomePreviewRegionMarkup(item, kind, previews)}</div></article>`;
  }).join("");
  return `<section class="outcome-cards" aria-label="${escape(t("outcome-heading"))}" data-outcome-session="${escape(String(session?.id ?? ""))}"><div class="outcome-cards-head"><b>${escape(t("outcome-heading"))}</b><span>${escape(t("outcome-count").replace("{count}", String(entries.length)))}</span></div><div class="outcome-list">${rows}</div></section>`;
}

function updateOutcomePreviewDom(id, item, record) {
  const kind = outcomeKindFor(item);
  if (kind === "") return;
  const markup = `${outcomePreviewBodyMarkup(item, kind, record)}${outcomePreviewActionsMarkup(item, kind, record)}`;
  const nodes = typeof document.querySelectorAll === "function" ? document.querySelectorAll("[data-outcome-preview]") : [];
  nodes.forEach((node) => {
    if (node?.dataset?.outcomePreview !== id) return;
    node.innerHTML = markup;
  });
}

async function loadOutcomePreview(item) {
  const id = String(item?.id || "");
  if (id.length === 0) return undefined;
  if (!state.outcomePreviews || typeof state.outcomePreviews.get !== "function") state.outcomePreviews = new Map();
  if (!state.outcomePreviewRequests || typeof state.outcomePreviewRequests.get !== "function") state.outcomePreviewRequests = new Map();
  const fingerprint = outcomeFingerprint(item);
  const cached = state.outcomePreviews.get(id);
  if (cached && cached.fingerprint === fingerprint) {
    updateOutcomePreviewDom(id, item, cached);
    return cached.preview;
  }
  if (state.outcomePreviewRequests.get(id) === fingerprint) return undefined;
  state.outcomePreviewRequests.set(id, fingerprint);
  let record;
  try {
    const preview = await api(`/api/workbench/deliverables/${encodeURIComponent(id)}/preview`);
    record = { fingerprint, preview };
  } catch (error) {
    record = { fingerprint, preview: { id, error: error instanceof Error ? error.message : String(error) } };
  }
  if (state.outcomePreviewRequests.get(id) !== fingerprint) return undefined;
  state.outcomePreviewRequests.delete(id);
  state.outcomePreviews.set(id, record);
  updateOutcomePreviewDom(id, item, record);
  return record.preview;
}

async function hydrateOutcomePreviews(session) {
  const entries = visibleOutcomes(session);
  const pending = [];
  for (const { item, kind } of entries) {
    if (outcomePreviewRecord(item) !== undefined) continue;
    if (kind === "video" && Number(item.sizeBytes) > 8 * 1024 * 1024) continue;
    pending.push(loadOutcomePreview(item));
  }
  if (pending.length > 0) await Promise.all(pending);
}

function workbenchCategoryLabel(category) {
  return t(`workbench-category-${category}`);
}

function formatWorkbenchTime(value) {
  const parsed = Date.parse(String(value ?? ""));
  if (!Number.isFinite(parsed)) return "—";
  return new Intl.DateTimeFormat(state.locale || "zh-CN", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(parsed));
}

function renderWorkbench(payload) {
  state.workbench = payload;
  state.workbenchError = null;
  if ($("workbench-status")) {
    $("workbench-status").textContent = payload?.generatedAt
      ? t("workbench-status").replace("{time}", formatWorkbenchTime(payload.generatedAt))
      : t("workbench-loading");
  }
  renderWorkbenchStarters();
  renderWelcomeStarters();
}

function renderWorkbenchStarters() {
  const host = $("workbench-starter-grid");
  if (!host) return;
  if (state.workbenchError) {
    host.innerHTML = `<div class="workbench-empty"><b>${escape(t("workbench-error-title"))}</b><p>${escape(t("workbench-error-body"))}</p></div>`;
    return;
  }
  if (state.workbenchLoading && state.workbench === null) {
    host.innerHTML = `<div class="workbench-empty"><b>${escape(t("workbench-loading"))}</b></div>`;
    return;
  }
  const starters = Array.isArray(state.workbench?.starters) ? state.workbench.starters : [];
  if (starters.length === 0) {
    host.innerHTML = `<div class="workbench-empty"><b>${escape(t("workbench-starter-empty"))}</b></div>`;
    return;
  }
  const blocked = starters.filter((starter) => !starter.available);
  const missing = [...new Set(blocked.flatMap((starter) => Array.isArray(starter.blockedBy) ? starter.blockedBy : []))];
  const prerequisiteBanner = blocked.length === 0
    ? ""
    : `<div class="workbench-starter-banner"><div><b>${escape(t("workbench-starter-prerequisites").replace("{requirements}", missing.join(state.locale === "en" ? ", " : "、") || "—"))}</b></div><button class="secondary" type="button" data-workbench-attention="settings" data-workbench-section="agents">${escape(t("workbench-starter-open-settings"))}</button></div>`;
  host.innerHTML = `${prerequisiteBanner}${starters.map((starter) => `<article class="workbench-starter${starter.available ? "" : " is-blocked"}"><span class="workbench-starter-category">${escape(workbenchCategoryLabel(starter.category))}</span><h3>${escape(starter.title)}</h3><p>${escape(starter.description)}</p><p class="workbench-starter-safety"><b>${escape(t("workbench-starter-safety"))}</b> ${escape(starter.safety)}</p>${starter.available ? "" : `<p class="workbench-starter-blocked">${escape(t("workbench-starter-blocked").replace("{requirements}", starter.blockedBy.join(state.locale === "en" ? ", " : "、")))}</p>`}<button class="primary" type="button" data-starter-id="${escape(starter.id)}" ${starter.available ? "" : "disabled"}>${escape(t("workbench-starter-use"))}</button></article>`).join("")}`;
}

function renderWelcomeStarters() {
  const host = $("welcome-starters");
  if (!host) return;
  const starters = (Array.isArray(state.workbench?.starters) ? state.workbench.starters : [])
    .filter((starter) => starter.available)
    .slice(0, 3);
  if (starters.length === 0) {
    host.innerHTML = "";
    host.hidden = true;
    return;
  }
  host.hidden = false;
  host.innerHTML = starters.map((starter, index) => `<button class="starter-card" type="button" data-starter-id="${escape(starter.id)}"><span class="starter-index">${String(index + 1).padStart(2, "0")} · ${escape(workbenchCategoryLabel(starter.category))}</span><b>${escape(starter.title)}</b><small>${escape(starter.description)}</small><span class="starter-arrow" aria-hidden="true">→</span></button>`).join("");
}

function openWorkbench(options = {}) {
  const notify = typeof options === "object" && options !== null ? options.notify !== false : true;
  if ($("settings-modal")?.getAttribute("aria-hidden") === "false") closeSettings();
  if ($("schedule-modal")?.getAttribute("aria-hidden") === "false") closeSchedules();
  if (typeof voiceInput !== "undefined" && voiceInput.state !== "idle" && typeof cancelVoiceInput === "function") cancelVoiceInput({ restore: true });
  state.workbenchReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  if (notify) notifyDesktopNavigation("workbench");
  $("workbench-modal").setAttribute("aria-hidden", "false");
  setModalInert(true);
  if (typeof refreshSidebarNav === "function") refreshSidebarNav();
  void loadWorkbench();
  window.setTimeout(() => {
    const target = document.querySelector("#workbench-starter-grid .workbench-starter .primary:not([disabled])") ?? $("workbench-close");
    if (target instanceof HTMLElement) target.focus();
  }, 0);
}

function closeWorkbench() {
  if ($("workbench-modal").getAttribute("aria-hidden") === "true") return;
  $("workbench-modal").setAttribute("aria-hidden", "true");
  setModalInert(false);
  notifyDesktopNavigation("conversation");
  const returnFocus = state.workbenchReturnFocus;
  state.workbenchReturnFocus = null;
  if (returnFocus instanceof HTMLElement
    && document.contains(returnFocus)
    && returnFocus.closest("[inert]") === null) returnFocus.focus();
  else focusComposerIfVisible();
}

async function loadWorkbench() {
  if (state.workbenchLoading) {
    state.workbenchReloadPending = true;
    return;
  }
  state.workbenchLoading = true;
  state.workbenchError = null;
  renderWorkbenchStarters();
  try {
    renderWorkbench(await api("/api/workbench?limit=200"));
  } catch (error) {
    state.workbenchError = error.message;
    state.workbench = null;
    console.error("Workbench load failed", error);
    if ($("workbench-status")) $("workbench-status").textContent = t("workbench-error-title");
    announce(t("workbench-error-body"), true);
  } finally {
    state.workbenchLoading = false;
    renderWorkbenchStarters();
    if (state.workbenchReloadPending) {
      state.workbenchReloadPending = false;
      void loadWorkbench();
    }
  }
}

function useStarter(id) {
  const starter = (Array.isArray(state.workbench?.starters) ? state.workbench.starters : [])
    .find((candidate) => candidate.id === id);
  if (starter === undefined) return;
  if (!starter.available) {
    announce(t("workbench-starter-blocked").replace("{requirements}", starter.blockedBy.join(state.locale === "en" ? ", " : "、")), true);
    return;
  }
  state.composingNew = true;
  state.newConversationId = null;
  state.selectedId = null;
  state.contextLedger = null;
  state.contextLedgerConversation = "";
  closeContextPopover({ focus: false });
  renderContextTrigger();
  localStorage.removeItem("clone-ai:selected-session");
  $("query").value = starter.prompt;
  resizeComposer();
  renderSessions(state.dashboard?.sessions || []);
  renderSession(null);
  closeWorkbench();
  announce(t("workbench-starter-fill"));
  $("query").focus();
}

function knownDeliverable(id) {
  const sessionItems = Array.isArray(state.currentSession?.deliverables) ? state.currentSession.deliverables : [];
  return sessionItems.find((candidate) => candidate.id === id)
    ?? workbenchDeliverables().find((candidate) => candidate.id === id);
}

async function fetchDeliverablePreview(id) {
  const cached = state.outcomePreviews && typeof state.outcomePreviews.get === "function"
    ? state.outcomePreviews.get(id)
    : undefined;
  const item = knownDeliverable(id);
  if (item !== undefined) {
    const preview = await loadOutcomePreview(item);
    if (preview !== undefined) return preview;
  }
  if (cached?.preview !== undefined) return cached.preview;
  try {
    return await api(`/api/workbench/deliverables/${encodeURIComponent(id)}/preview`);
  } catch {
    return undefined;
  }
}

async function revealDeliverable(id) {
  const preview = await fetchDeliverablePreview(id);
  const path = preview?.absolutePath;
  if (typeof path !== "string" || path.length === 0) return;
  if (typeof window.CloneNative?.revealInFinder === "function") {
    window.CloneNative.revealInFinder(path);
    return;
  }
  void navigator.clipboard.writeText(path)
    .then(() => announce(t("workbench-reveal-unavailable")))
    .catch(() => announce(t("local-request-failed"), true));
}

async function copyDeliverablePath(id) {
  const preview = await fetchDeliverablePreview(id);
  const path = preview?.absolutePath;
  if (typeof path !== "string" || path.length === 0) return;
  void navigator.clipboard.writeText(path)
    .then(() => announce(t("workbench-copied")))
    .catch(() => announce(t("local-request-failed"), true));
}

async function openOutcome(id) {
  const item = knownDeliverable(id);
  const target = item?.conversationId || item?.runId;
  if (typeof target !== "string" || target.length === 0) return;
  state.composingNew = false;
  await selectSession(target);
  window.setTimeout(() => {
    const node = [...document.querySelectorAll("[data-outcome-id]")]
      .find((candidate) => candidate?.dataset?.outcomeId === id);
    if (!(node instanceof HTMLElement)) return;
    node.scrollIntoView?.({ block: "center", behavior: "smooth" });
    node.classList.add("is-jump-target");
    window.setTimeout(() => node.classList.remove("is-jump-target"), 1600);
  }, 0);
}

function agentRoleLabel(role) { return ({ general: t("role-general"), direct: t("role-direct"), research: t("role-research"), draft: t("role-draft"), review: t("role-review"), external: t("role-external") }[role] || role); }
function providerLabel(id) { return ({ "codex-cli": "Codex CLI", "claude-code": "Claude Code", pi: "Pi" }[id] || id); }
function renderSettings(settings) {
  state.settings = settings;
  renderAgentPage();
  void loadModelProviders();
}
function renderGateways(gateways) {
  state.gateways = gateways;
  renderAgentPage();
  renderComposerChoice();
  renderContextWindowSettings();
  renderModelsPage();
  void autoConfigureGateway();
  scheduleGatewayProbe();
}

function applySimpleExperience() {
  // The full product shell is the default again: never hide rich navigation or settings tabs.
  // 完整产品界面恢复为默认：不再隐藏任何导航入口或设置分区。
  for (const className of ["consumer-shell", "experience-advanced", "experience-workbench", "experience-schedules", "experience-mobile", "experience-memory"]) {
    document.body.classList.remove(className);
  }
  delete document.body.dataset.experience;
  const show = (id) => {
    const element = $(id);
    if (element instanceof HTMLElement) element.hidden = false;
  };
  for (const id of ["schedule-open", "workbench-open", "workbench-dev-toggle", "settings-tab-models", "settings-tab-audit", "settings-tab-agents", "settings-tab-tools", "settings-tab-memory", "settings-tab-context", "settings-tab-safety", "settings-tab-situation"]) show(id);
  const settingsShell = document.querySelector(".settings-shell");
  if (settingsShell) settingsShell.classList.remove("is-single-tab");
  if (!state.settingsSection || state.settingsSection === "simple") state.settingsSection = "agents";
  syncComposerOffset();
}

function syncSimpleExperienceFromConfig(config) {
  const source = config?.simpleExperience;
  if (!source || typeof source !== "object") return;
  if (typeof source.voiceAutoSend === "boolean") state.simpleExperience.voiceAutoSend = source.voiceAutoSend;
}

let autoGatewayApplying = false;
let autoGatewayPollTimer = null;
function gatewayProvidesMainModel() {
  const gateway = state.gateways.find((candidate) => candidate.id === "magpie");
  const models = (gateway?.models || []).filter((model) => model.compatible !== false);
  return Boolean(gateway?.running && models.length > 0);
}
function scheduleGatewayProbe() {
  if ($("settings-modal")?.getAttribute("aria-hidden") === "false") return;
  if (autoGatewayPollTimer !== null || state.config?.config?.mainAgentModel || gatewayProvidesMainModel()) return;
  autoGatewayPollTimer = window.setTimeout(() => {
    autoGatewayPollTimer = null;
    if (document.hidden) {
      scheduleGatewayProbe();
      return;
    }
    void refreshGateways();
  }, 3000);
}
async function autoConfigureGateway() {
  if ($("settings-modal")?.getAttribute("aria-hidden") === "false") return;
  if (autoGatewayApplying || state.config?.config?.mainAgentModel) return;
  if (state.autoGatewayError && Date.now() - (state.autoGatewayAttemptAt || 0) < 15000) return;
  const gateway = state.gateways.find((candidate) => candidate.id === "magpie");
  const models = (gateway?.models || []).filter((model) => model.compatible !== false);
  if (!gateway?.running || models.length === 0) {
    return;
  }
  autoGatewayApplying = true;
  state.autoGatewayAttemptAt = Date.now();
  try {
    const result = await api("/api/gateways/magpie/apply", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: models[0].id }),
    });
    if (state.config?.config) {
      state.config.config.mainAgentBaseUrl = result.config?.mainAgentBaseUrl;
      state.config.config.mainAgentModel = result.config?.mainAgentModel;
    }
    state.autoGatewayError = "";
    state.signatures.agentPage = "";
    renderAgentPage();
  } catch (error) {
    state.autoGatewayError = error instanceof Error ? error.message : String(error);
  } finally {
    autoGatewayApplying = false;
  }
}

function contextWindowCatalog() {
  const seen = new Set();
  const list = [];
  const push = (id, label, maxWindow) => {
    const value = String(id || "").trim();
    if (!value || seen.has(value)) return;
    seen.add(value);
    list.push({ id: value, label: String(label || value), maxWindow: Number(maxWindow) > 0 ? Number(maxWindow) : null });
  };
  for (const model of state.gateways.find((candidate) => candidate.id === "magpie")?.models || []) {
    push(model.id, model.name || model.id, model.contextWindow);
  }
  for (const model of state.modelOptions || []) {
    push(model.reference || model.id, model.label || model.id, model.contextWindow);
  }
  const config = state.config?.config || {};
  const defaultModel = config.mainAgentModel;
  if (defaultModel && !seen.has(defaultModel)) push(defaultModel, defaultModel, null);
  for (const key of Object.keys(config.modelContextWindows || {})) {
    if (!seen.has(key)) push(key, key, null);
  }
  return list;
}

function effectiveContextWindowFor(modelId, maxWindow) {
  const config = state.config?.config || {};
  const perModel = config.modelContextWindows?.[modelId];
  if (Number(perModel) > 0) return { window: Number(perModel), source: "model" };
  if (Number(config.contextWindow) > 0) return { window: Number(config.contextWindow), source: "global" };
  if (Number(maxWindow) > 0) return { window: Number(maxWindow), source: "max" };
  return { window: 128_000, source: "fallback" };
}

function contextWindowSourceLabel(source) {
  if (source === "model") return "单模型自定义";
  if (source === "global") return "全局默认";
  if (source === "fallback") return "回退默认 (128k)";
  return "模型最大窗口";
}

function contextWindowBadgeMarkup(modelId) {
  const id = String(modelId || state.config?.config?.mainAgentModel || "").trim();
  const catalog = contextWindowCatalog();
  const entry = catalog.find((item) => item.id === id);
  const effective = effectiveContextWindowFor(entry?.id || id, entry?.maxWindow);
  return `<div class="context-window-badge-row"><span class="context-window-fact">${escape(t("context-window-effective"))}：<b>${effective.window.toLocaleString()}</b> tokens（${escape(contextWindowSourceLabel(effective.source))}，85% 压缩于 ${Math.round(effective.window * 0.85).toLocaleString()}）</span><button class="link-button" type="button" data-open-context-window-settings>${escape(t("context-window-open-settings"))}</button></div>`;
}

function updateContextWindowPreviewCells() {
  const globalRaw = $("context-window-global")?.value.trim() ?? "";
  const globalValue = Number(globalRaw) > 0 ? Number(globalRaw) : 0;
  document.querySelectorAll("[data-context-window-model]").forEach((input) => {
    const modelId = input.dataset.contextWindowModel;
    const raw = input.value.trim();
    const override = raw === "" ? 0 : Number(raw);
    const entry = contextWindowCatalog().find((item) => item.id === modelId);
    let window = 0;
    let source = "max";
    if (override > 0) { window = override; source = "model"; }
    else if (globalValue > 0) { window = globalValue; source = "global"; }
    else if (Number(entry?.maxWindow) > 0) { window = Number(entry.maxWindow); source = "max"; }
    else { window = 128_000; source = "fallback"; }
    const cell = input.closest("tr")?.querySelector("[data-context-window-effective-cell]");
    if (cell) {
      cell.innerHTML = `${window.toLocaleString()} <span class="context-window-sub">${escape(contextWindowSourceLabel(source))} · 85% = ${Math.round(window * 0.85).toLocaleString()}</span>`;
    }
  });
  const summary = $("context-window-summary");
  if (summary) summary.textContent = globalValue > 0 ? `${globalValue.toLocaleString()} tokens` : "按模型最大窗口";
  const defaultEntry = contextWindowCatalog().find((item) => item.id === state.config?.config?.mainAgentModel) || contextWindowCatalog()[0];
  const currentLine = $("context-window-current");
  if (currentLine && defaultEntry) {
    const rawModelOverride = document.querySelector(`[data-context-window-model="${CSS.escape(defaultEntry.id)}"]`)?.value?.trim() ?? "";
    const override = rawModelOverride === "" ? 0 : Number(rawModelOverride);
    const window = override > 0 ? override : globalValue > 0 ? globalValue : (Number(defaultEntry.maxWindow) > 0 ? Number(defaultEntry.maxWindow) : 128_000);
    const source = override > 0 ? "model" : globalValue > 0 ? "global" : (Number(defaultEntry.maxWindow) > 0 ? "max" : "fallback");
    currentLine.innerHTML = `${escape(t("context-window-effective"))}（<code>${escape(defaultEntry.id)}</code>，${escape(contextWindowSourceLabel(source))}）：<b>${window.toLocaleString()}</b> tokens · ${escape(t("context-window-compact-at"))}：<b>${Math.round(window * 0.85).toLocaleString()}</b> tokens（85%）`;
  }
}

function renderContextWindowSettings() {
  const globalInput = $("context-window-global");
  const modelsHost = $("context-window-models");
  if (!globalInput || !modelsHost) return;
  const config = state.config?.config || {};
  const globalValue = Number(config.contextWindow) > 0 ? Number(config.contextWindow) : "";
  const overrides = config.modelContextWindows || {};
  const catalog = contextWindowCatalog();
  const configSignature = JSON.stringify([globalValue, overrides]);
  const catalogSignature = JSON.stringify([catalog.map((item) => [item.id, item.maxWindow]), state.locale]);
  if (document.activeElement !== globalInput || globalInput.dataset.signature !== configSignature) {
    if (globalInput.dataset.signature !== configSignature) {
      globalInput.value = String(globalValue);
      globalInput.dataset.signature = configSignature;
    }
  }
  const renderedConfig = modelsHost.dataset.configSignature ?? "";
  if (modelsHost.dataset.catalogSignature !== catalogSignature || renderedConfig !== configSignature) {
    const editingInTable = modelsHost.contains(document.activeElement);
    if (!editingInTable || modelsHost.dataset.catalogSignature !== catalogSignature || renderedConfig === "") {
      const rows = catalog.map((model) => {
        const current = overrides[model.id];
        const effective = effectiveContextWindowFor(model.id, model.maxWindow);
        return `<tr>
          <td><b>${escape(model.label)}</b><span class="context-window-sub">${escape(model.id)}</span></td>
          <td>${model.maxWindow ? `${Number(model.maxWindow).toLocaleString()} tokens` : "未报告"}</td>
          <td><input class="c-input" type="number" min="1024" max="10000000" step="1" data-context-window-model="${escape(model.id)}" value="${Number(current) > 0 ? Number(current) : ""}" placeholder="留空跟随默认" aria-label="${escape(model.id)} 上下文窗口" /></td>
          <td data-context-window-effective-cell>${effective.window.toLocaleString()} <span class="context-window-sub">${escape(contextWindowSourceLabel(effective.source))} · 85% = ${Math.round(effective.window * 0.85).toLocaleString()}</span></td>
        </tr>`;
      }).join("");
      modelsHost.innerHTML = catalog.length
        ? `<div style="overflow-x:auto"><table class="context-window-table"><thead><tr><th>${escape(t("context-window-col-model"))}</th><th>${escape(t("context-window-col-max"))}</th><th>${escape(t("context-window-col-override"))}</th><th>${escape(t("context-window-col-effective"))}</th></tr></thead><tbody>${rows}</tbody></table></div>`
        : `<p class="memory-empty">暂未检测到网关模型列表；可直接在上方设置全局默认窗口。</p>`;
      modelsHost.dataset.catalogSignature = catalogSignature;
      modelsHost.dataset.configSignature = configSignature;
    } else {
      modelsHost.querySelectorAll("[data-context-window-model]").forEach((input) => {
        if (document.activeElement === input) return;
        const current = overrides[input.dataset.contextWindowModel];
        input.value = Number(current) > 0 ? String(Number(current)) : "";
      });
      modelsHost.dataset.configSignature = configSignature;
    }
  }
  const defaultModel = config.mainAgentModel || "默认模型";
  const defaultEntry = catalog.find((item) => item.id === config.mainAgentModel) || catalog[0];
  const summary = $("context-window-summary");
  if (summary) summary.textContent = globalValue !== "" ? `${Number(globalValue).toLocaleString()} tokens` : "按模型最大窗口";
  const currentLine = $("context-window-current");
  if (currentLine && defaultEntry) {
    const effective = effectiveContextWindowFor(defaultEntry.id, defaultEntry.maxWindow);
    currentLine.innerHTML = `${escape(t("context-window-effective"))}（<code>${escape(defaultModel)}</code>，${escape(contextWindowSourceLabel(effective.source))}）：<b>${effective.window.toLocaleString()}</b> tokens · ${escape(t("context-window-compact-at"))}：<b>${Math.round(effective.window * 0.85).toLocaleString()}</b> tokens（85%）`;
  } else if (currentLine) {
    currentLine.textContent = globalValue !== "" ? `${t("context-window-effective")}：${Number(globalValue).toLocaleString()} tokens` : "每个模型默认使用自身最大窗口";
  }
}

async function saveContextWindowForm(event) {
  event?.preventDefault();
  const globalRaw = $("context-window-global")?.value.trim() ?? "";
  const body = { modelContextWindows: {} };
  if (globalRaw === "" || Number(globalRaw) === 0) body.contextWindow = 0;
  else body.contextWindow = Number(globalRaw);
  document.querySelectorAll("[data-context-window-model]").forEach((input) => {
    const raw = input.value.trim();
    body.modelContextWindows[input.dataset.contextWindowModel] = raw === "" ? 0 : Number(raw);
  });
  try {
    const result = await api("/api/config", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (state.config) state.config.config = result.config || { ...state.config.config, contextWindow: body.contextWindow || undefined, modelContextWindows: undefined };
    delete $("context-window-global")?.dataset.signature;
    await refresh({ preserveScroll: true });
    renderContextWindowSettings();
    announce(t("context-window-saved"));
    const returnSection = state.settingsReturnSection;
    state.settingsReturnSection = null;
    if (returnSection && returnSection !== "context" && $(`settings-tab-${returnSection}`)?.hidden !== true) selectSettingsSection(returnSection);
  } catch (error) {
    announce(error.message, true);
  }
}

async function resetAllContextWindows() {
  const globalInput = $("context-window-global");
  if (globalInput) globalInput.value = "";
  document.querySelectorAll("[data-context-window-model]").forEach((input) => { input.value = ""; });
  await saveContextWindowForm();
}
function toolsRiskLabel(risk) {
  return ({
    read: t("tools-read"),
    write: t("tools-write"),
    network: t("tools-network"),
    external: t("tools-external"),
  }[risk] || risk);
}

/** A tool's readable summary and parameters: the probe schema first, the description second. 工具的可读摘要与参数：优先探测 Schema，其次描述。 */
function toolMeta(description, schema) {
  const parsed = globalThis.CloneToolFormat?.describeTool?.(description) ?? { summary: String(description ?? ""), params: [] };
  const fromSchema = schema === undefined ? [] : globalThis.CloneToolFormat?.paramsFromSchema?.(schema) ?? [];
  return { summary: parsed.summary, params: fromSchema.length > 0 ? fromSchema : parsed.params };
}

function toolRiskBadge(risk) {
  return `<span class="tool-risk tool-risk-${escape(risk)}">${escape(toolsRiskLabel(risk))}</span>`;
}

function toolParamsTable(params) {
  const rows = params.map((param) => {
    const notes = [];
    if (param.default) notes.push(t("tools-param-default").replace("{value}", param.default));
    if (param.note) notes.push(param.note);
    return `<tr><td><code>${escape(param.name)}</code></td><td>${param.type ? `<code>${escape(param.type)}</code>` : "—"}</td><td class="${param.required ? "tool-param-required" : "tool-param-optional"}">${escape(param.required ? t("tools-param-required") : t("tools-param-optional"))}</td><td>${notes.length > 0 ? escape(notes.join("；")) : "—"}</td></tr>`;
  }).join("");
  return `<table class="tool-params"><thead><tr><th>${escape(t("tools-param-name"))}</th><th>${escape(t("tools-param-type"))}</th><th>${escape(t("tools-param-requirement"))}</th><th>${escape(t("tools-param-detail"))}</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function toolCategoryEmpty(text) {
  return `<div class="tool-empty"><p>${escape(text)}</p></div>`;
}

/** Every server is one jump row; the list never prints a tool body. 每个服务器都是一行跳转；列表从不打印工具正文。 */
function serverRow(server) {
  const tools = Array.isArray(server.tools) ? server.tools : [];
  const status = server.enabled ? t("tools-loaded") : t("tools-not-loaded");
  return `<button class="tool-list-row" type="button" data-tool-detail="${escape(server.id)}"><span class="tool-list-main"><b>${escape(server.id)}</b><small>${escape(server.transport)} · ${tools.length} ${escape(t("tools-tools"))} · ${escape(status)}</small></span><span class="tool-list-chevron" aria-hidden="true">›</span></button>`;
}

/** Every skill is one jump row. 每个技能都是一行跳转。 */
function skillRow(skill) {
  return `<button class="tool-list-row" type="button" data-skill-detail="${escape(skill.name)}"><span class="tool-list-main"><b>${escape(skill.name)}</b><small>${escape(skill.description)}</small></span><span class="tool-list-chevron" aria-hidden="true">›</span></button>`;
}

const EMAIL_PROVIDERS = [
  {
    id: "gmail",
    name: "Gmail / Google",
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    startTls: false,
    loginUrl: "https://accounts.google.com/",
    helpUrl: "https://myaccount.google.com/apppasswords",
    note: "Google 账号需要先开启两步验证，再生成应用专用密码；不要使用网页登录密码。",
  },
  {
    id: "outlook",
    name: "Outlook / Microsoft",
    host: "smtp.office365.com",
    port: 587,
    secure: false,
    startTls: true,
    loginUrl: "https://outlook.live.com/mail/",
    helpUrl: "https://account.microsoft.com/security",
    note: "在 Microsoft 账户安全设置中启用 SMTP 认证或应用密码；部分账户需要管理员开启 SMTP AUTH。",
  },
  {
    id: "qq",
    name: "QQ 邮箱",
    host: "smtp.qq.com",
    port: 465,
    secure: true,
    startTls: false,
    loginUrl: "https://mail.qq.com/",
    helpUrl: "https://service.mail.qq.com/",
    note: "QQ 邮箱 → 设置 → 账户 → POP3/IMAP/SMTP 服务，开启 SMTP 并生成授权码；密码处填授权码。",
  },
  {
    id: "163",
    name: "163 邮箱",
    host: "smtp.163.com",
    port: 465,
    secure: true,
    startTls: false,
    loginUrl: "https://mail.163.com/",
    helpUrl: "https://mail.163.com/",
    note: "163 邮箱 → 设置 → POP3/SMTP/IMAP，开启 SMTP 并生成授权码；密码处填授权码。",
  },
  {
    id: "icloud",
    name: "iCloud 邮箱",
    host: "smtp.mail.me.com",
    port: 587,
    secure: false,
    startTls: true,
    loginUrl: "https://www.icloud.com/mail/",
    helpUrl: "https://appleid.apple.com/",
    note: "Apple ID 需要开启双重认证，并在 Apple ID 安全设置中生成 App 专用密码。",
  },
  {
    id: "custom",
    name: "自定义 SMTP",
    host: "",
    port: 587,
    secure: false,
    startTls: true,
    loginUrl: "",
    helpUrl: "",
    note: "填写邮箱服务商提供的 SMTP 主机、端口和授权码；非本机服务器必须使用 TLS。",
  },
];

function emailProviderPreset(id) {
  return EMAIL_PROVIDERS.find((provider) => provider.id === id) ?? EMAIL_PROVIDERS[0];
}

function renderEmailConnector() {
  const host = $("email-connector-card");
  if (!host) return;
  const status = state.emailConnector;
  const selectedId = state.emailConnectorProvider || status?.provider || "gmail";
  const selected = emailProviderPreset(selectedId);
  const statusText = status?.configured
    ? `已连接 ${status.email || ""}`.trim()
    : status?.hasPassword
      ? "需要完成配置"
      : "未连接";
  const emailValue = status?.email || "";
  const hostValue = status?.host || selected.host;
  const portValue = status?.port ?? selected.port;
  const secure = status?.secure ?? selected.secure;
  const startTls = status?.startTls ?? selected.startTls;
  const providerButtons = EMAIL_PROVIDERS.map((provider) => `<button type="button" class="email-provider${provider.id === selected.id ? " is-active" : ""}" data-email-provider="${escape(provider.id)}"><b>${escape(provider.name)}</b><small>${escape(provider.host || "自定义")}</small></button>`).join("");
  const links = [
    selected.loginUrl ? `<button type="button" class="link-button" data-email-open-url="${escape(selected.loginUrl)}">打开邮箱登录 ↗</button>` : "",
    selected.helpUrl ? `<button type="button" class="link-button" data-email-open-url="${escape(selected.helpUrl)}">获取授权码 ↗</button>` : "",
  ].filter(Boolean).join("");
  host.innerHTML = `<div class="settings-card email-connector-card">
      <div class="email-connector-head">
        <div><h4>连接邮箱</h4><p>连接 Gmail、Outlook、QQ 邮箱、163、iCloud 或自定义 SMTP。发送邮件仍需你在审批卡中确认。</p></div>
        <span class="settings-value" id="email-connector-status">${escape(statusText)}</span>
      </div>
      <div class="email-provider-grid" role="group" aria-label="邮箱服务商">${providerButtons}</div>
      <form id="email-connector-form" class="mobile-binding-form email-connector-form">
        <label>邮箱地址<input id="email-connector-email" type="email" autocomplete="email" placeholder="you@example.com" value="${escape(emailValue)}" /></label>
        <label>授权码 / 应用专用密码<input id="email-connector-password" type="password" autocomplete="new-password" placeholder="${status?.hasPassword ? "已保存，留空则保留" : "从邮箱设置获取授权码"}" /></label>
        <label>SMTP 服务器<input id="email-connector-host" type="text" autocomplete="off" placeholder="smtp.example.com" value="${escape(hostValue)}" /></label>
        <label>端口<input id="email-connector-port" type="number" min="1" max="65535" value="${escape(String(portValue))}" /></label>
        <div class="email-connector-tls">
          <label class="email-connector-check"><input id="email-connector-secure" type="checkbox"${secure ? " checked" : ""} /> SSL/TLS</label>
          <label class="email-connector-check"><input id="email-connector-starttls" type="checkbox"${startTls ? " checked" : ""} /> STARTTLS</label>
        </div>
        <div class="email-connector-help"><p>${escape(selected.note)}</p><div>${links}</div></div>
        <div class="mobile-binding-actions email-connector-actions">
          <button class="primary" type="submit">保存并连接</button>
          <span class="mobile-binding-hint" id="email-connector-hint"></span>
        </div>
      </form>
    </div>`;
}

async function loadEmailConnector({ force = false } = {}) {
  if (state.emailConnectorLoading && !force) return;
  state.emailConnectorLoading = true;
  try {
    const status = await api("/api/connectors/email");
    state.emailConnector = status;
    if (typeof status?.provider === "string" && status.provider.length > 0) {
      state.emailConnectorProvider = status.provider;
    }
    renderEmailConnector();
  } catch (error) {
    const host = $("email-connector-card");
    if (host) host.innerHTML = `<div class="settings-card email-connector-card"><p class="memory-empty">${escape(error instanceof Error ? error.message : String(error))}</p></div>`;
  } finally {
    state.emailConnectorLoading = false;
  }
}

async function saveEmailConnector() {
  const email = $("email-connector-email")?.value.trim() ?? "";
  const password = $("email-connector-password")?.value ?? "";
  const host = $("email-connector-host")?.value.trim() ?? "";
  const port = Number($("email-connector-port")?.value ?? "");
  const secure = $("email-connector-secure")?.checked === true;
  const startTls = $("email-connector-starttls")?.checked === true;
  const hint = $("email-connector-hint");
  if (hint) hint.textContent = "正在连接…";
  try {
    const status = await api("/api/connectors/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: state.emailConnectorProvider || "gmail",
        email,
        password,
        host,
        port,
        secure,
        startTls,
      }),
    });
    state.emailConnector = status;
    state.emailConnectorProvider = status?.provider || state.emailConnectorProvider;
    renderEmailConnector();
    announce("邮箱已连接。");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (hint) hint.textContent = message;
    announce(message, true);
  }
}

function renderToolsCatalog(catalog) {
  state.toolsCatalog = catalog;
  const host = $("tools-catalog");
  if (!host) return;
  const servers = Array.isArray(catalog?.servers) ? catalog.servers : [];
  const skills = Array.isArray(catalog?.skills) ? catalog.skills : [];
  const enabledCount = servers.filter((server) => server.enabled).length;
  const summary = $("tools-summary");
  if (summary) summary.textContent = `${t("tools-loaded")} ${enabledCount}/${servers.length} · ${skills.length} ${t("tools-skills")}`;
  const errors = Array.isArray(catalog?.mcpErrors) && catalog.mcpErrors.length
    ? `<div class="tool-warning tool-category-warning"><h4>${escape(t("tools-mcp-errors"))}</h4>${catalog.mcpErrors.map((error) => `<p><code>${escape(error)}</code></p>`).join("")}</div>`
    : "";
  const rejected = Array.isArray(catalog?.rejectedSkills) && catalog.rejectedSkills.length
    ? `<details class="tool-rejected"><summary>${escape(t("tools-rejected"))} (${catalog.rejectedSkills.length})</summary><ul>${catalog.rejectedSkills.map((entry) => `<li><code>${escape(entry.path)}</code> ${escape(entry.reason)}</li>`).join("")}</ul></details>`
    : "";
  const roots = (Array.isArray(catalog?.skillRoots) ? catalog.skillRoots : []).map((root) => `<code>${escape(root)}</code>`).join(" · ");
  if (servers.length === 0 && skills.length === 0) {
    host.innerHTML = `<div class="tools-onboarding">
        <h4>${escape(t("tools-onboarding-title"))}</h4>
        <p>${escape(t("tools-onboarding-body"))}</p>
        <div class="tools-onboarding-actions">
          <button class="c-button c-button--primary" type="button" data-tools-market="mcp">${escape(t("tools-category-mcp-install"))}</button>
          <button class="c-button c-button--secondary" type="button" data-tools-market="skills">${escape(t("tools-category-skills-get"))}</button>
        </div>
      </div>
      <details class="tools-technical-notes"><summary>${escape(t("tools-technical"))}</summary><p>${escape(t("tools-skill-roots"))}: ${roots}</p><p>${escape(t("tools-next-run"))}</p></details>`;
    return;
  }
  host.innerHTML = `<section class="tool-category" data-tool-category="mcp">
      <div class="tool-category-head"><div><h4>${escape(t("tools-category-mcp"))}</h4><p>${enabledCount}/${servers.length} ${escape(t("tools-loaded"))}</p></div><button class="provider-install" type="button" data-tools-market="mcp">${escape(t("tools-category-mcp-install"))}</button></div>
      ${errors}
      <div class="tool-row-list">${servers.length ? servers.map(serverRow).join("") : toolCategoryEmpty(t("tools-empty"))}</div>
    </section>
    <section class="tool-category" data-tool-category="skills">
      <div class="tool-category-head"><div><h4>${escape(t("tools-category-skills"))}</h4><p>${skills.length} ${escape(t("tools-skills"))}</p></div><button class="provider-install" type="button" data-tools-market="skills">${escape(t("tools-category-skills-get"))}</button></div>
      <div class="tool-row-list">${skills.length ? skills.map(skillRow).join("") : toolCategoryEmpty(t("tools-no-skills"))}</div>
      ${rejected}
      <p class="agent-runtime-note tool-category-note">${escape(t("tools-skill-roots"))}: ${roots}</p>
    </section>
    <p class="agent-runtime-note">${escape(t("tools-next-run"))}</p>`;
  const top = currentToolsView();
  if (top?.kind === "server") renderToolsDetail();
  else if (top?.kind === "mcp-market") renderMarketResults();
  else if (top?.kind === "skill-market") renderSkillMarketResults();
}

function currentToolsView() {
  return state.toolsStack[state.toolsStack.length - 1];
}

/** The localized half of a registry text pair. 注册表文本对中当前语言的一条。 */
function registryText(value) {
  if (typeof value !== "object" || value === null) return String(value ?? "");
  return value[state.locale] || value.en || value["zh-CN"] || "";
}

function renderMarketResults() {
  const host = $("tools-market-results");
  if (!host) return;
  // Before the first response, "no results" would be a false empty state.
  // 首次响应之前，"没有结果"是一个假的空状态。
  if (!state.toolsMarketLoaded && state.toolsMarketError === null) {
    host.innerHTML = `<p class="memory-empty">${escape(t("tools-market-loading"))}</p>`;
    return;
  }
  if (state.toolsMarketLoading && state.toolsMarketResults.length === 0) {
    host.innerHTML = `<p class="memory-empty">${escape(t("tools-market-loading"))}</p>`;
    return;
  }
  if (state.toolsMarketError) {
    host.innerHTML = `<p class="memory-empty">${escape(state.toolsMarketError)}</p>`;
    return;
  }
  const entries = state.toolsMarketResults;
  const installed = new Set((state.toolsCatalog?.servers ?? []).map((server) => server.id));
  const installedCount = entries.filter((entry) => installed.has(entry.id)).length;
  const availableCount = entries.length - installedCount;
  const count = $("tools-market-count");
  if (count) {
    count.textContent = state.toolsMarketQuery.trim().length > 0
      ? t("tools-market-filtered").replace("{count}", String(entries.length)).replace("{total}", String(state.toolsMarketTotal))
      // The header and the grid must agree: available counts entries without a
      // server, installed counts the cards that show a management entry.
      // 头部与网格必须一致：“可安装”数没有服务器的条目，“已安装”数显示管理入口的卡片。
      : installedCount > 0
        ? t("tools-market-count-mixed").replace("{available}", String(availableCount)).replace("{installed}", String(installedCount))
        : t("tools-market-count").replace("{count}", String(availableCount));
  }
  if (entries.length === 0) {
    host.innerHTML = `<p class="memory-empty">${escape(t("tools-market-empty"))}</p>`;
    return;
  }
  host.innerHTML = entries.map((entry) => {
    const has = installed.has(entry.id);
    const needsInput = (Array.isArray(entry.inputs) ? entry.inputs : []).some((input) => input.required === true);
    const action = has
      ? `<button class="provider-install market-open" type="button" data-market-manage="${escape(entry.id)}">${escape(t("tools-market-manage"))}</button>`
      : `<button class="provider-install market-open" type="button" data-market-install-card="${escape(entry.id)}"${needsInput ? ` data-market-needs-input="1"` : ""}>${escape(t("tools-market-open"))}</button>`;
    return `<article class="market-card" data-market-card="${escape(entry.id)}">
      <div class="market-card-title"><h5>${escape(registryText(entry.name))}</h5><span class="market-flag">${escape(t(`tools-vendor-${entry.vendor}`))}</span>${has ? `<span class="market-installed">${escape(t("tools-market-installed"))}</span>` : ""}</div>
      <p>${escape(registryText(entry.summary))}</p>
      <code>${escape(entry.package)}</code>
      ${action}
    </article>`;
  }).join("");
}

async function refreshToolsMarket(query = state.toolsMarketQuery) {
  const input = $("tools-market-search");
  const next = typeof query === "string" ? query : "";
  state.toolsMarketQuery = next;
  if (input && input.value !== next) input.value = next;
  state.toolsMarketLoading = true;
  state.toolsMarketError = null;
  renderMarketResults();
  try {
    const result = await api(`/api/tools/registry?q=${encodeURIComponent(next)}`);
    state.toolsRegistry = Array.isArray(result.entries) ? result.entries : [];
    state.toolsMarketResults = state.toolsRegistry;
    state.toolsMarketTotal = typeof result.total === "number" ? result.total : state.toolsRegistry.length;
  } catch (error) {
    state.toolsMarketError = error.message || t("tools-market-error");
    state.toolsRegistry = [];
    state.toolsMarketResults = [];
  } finally {
    state.toolsMarketLoading = false;
    state.toolsMarketLoaded = true;
    renderMarketResults();
  }
}

function renderSkillMarketResults() {
  const host = $("skills-market-results");
  if (!host) return;
  if (!state.skillsMarketLoaded && state.skillsMarketError === null) {
    host.innerHTML = `<p class="memory-empty">${escape(t("skills-market-loading"))}</p>`;
    return;
  }
  if (state.skillsMarketLoading && state.skillsMarketResults.length === 0) {
    host.innerHTML = `<p class="memory-empty">${escape(t("skills-market-loading"))}</p>`;
    return;
  }
  if (state.skillsMarketError) {
    host.innerHTML = `<p class="memory-empty">${escape(state.skillsMarketError)}</p>`;
    return;
  }
  const entries = state.skillsMarketResults;
  const installed = new Set((state.toolsCatalog?.skills ?? []).map((skill) => skill.name));
  const count = $("skills-market-count");
  if (count) {
    count.textContent = state.skillsMarketQuery.trim().length > 0
      ? t("skills-market-filtered").replace("{count}", String(entries.length)).replace("{total}", String(state.skillsMarketTotal))
      : t("skills-market-count").replace("{count}", String(entries.filter((entry) => !installed.has(entry.name)).length));
  }
  if (entries.length === 0) {
    host.innerHTML = `<p class="memory-empty">${escape(t("skills-market-empty"))}</p>`;
    return;
  }
  host.innerHTML = entries.map((entry) => {
    const has = installed.has(entry.name);
    return `<article class="market-card" data-skill-card="${escape(entry.name)}">
      <div class="market-card-title"><h5>${escape(entry.name)}</h5><span class="market-flag">${escape(registryText(entry.category))}</span>${has ? `<span class="market-installed">${escape(t("tools-market-installed"))}</span>` : ""}</div>
      <p>${escape(registryText(entry.summary))}</p>
      <button class="provider-install market-open" type="button" data-skill-entry="${escape(entry.name)}">${escape(t("tools-market-view"))}</button>
    </article>`;
  }).join("");
}

async function refreshSkillMarket(query = state.skillsMarketQuery) {
  const input = $("skills-market-search");
  const next = typeof query === "string" ? query : "";
  state.skillsMarketQuery = next;
  if (input && input.value !== next) input.value = next;
  state.skillsMarketLoading = true;
  state.skillsMarketError = null;
  renderSkillMarketResults();
  try {
    const result = await api(`/api/skills/registry?q=${encodeURIComponent(next)}`);
    state.skillsRegistry = Array.isArray(result.entries) ? result.entries : [];
    state.skillsMarketResults = state.skillsRegistry;
    state.skillsMarketTotal = typeof result.total === "number" ? result.total : state.skillsRegistry.length;
  } catch (error) {
    state.skillsMarketError = error.message || t("skills-market-error");
    state.skillsRegistry = [];
    state.skillsMarketResults = [];
  } finally {
    state.skillsMarketLoading = false;
    state.skillsMarketLoaded = true;
    renderSkillMarketResults();
  }
}

function serverDetailMarkup(server) {
  const tools = Array.isArray(server.tools) ? server.tools : [];
  const status = server.enabled ? t("tools-loaded") : t("tools-not-loaded");
  const action = server.enabled ? t("tools-unload") : t("tools-load");
  const cards = tools.length > 0
    ? tools.map((tool) => {
        const meta = toolMeta(tool.description);
        return `<article class="tool-detail-card">
          <header><code>${escape(tool.name)}</code>${toolRiskBadge(tool.risk)}</header>
          ${meta.summary ? `<p class="tool-summary">${escape(meta.summary)}</p>` : ""}
          ${meta.params.length > 0 ? toolParamsTable(meta.params) : ""}
        </article>`;
      }).join("")
    : `<p class="memory-empty">${escape(t("tools-server-empty"))}</p>`;
  return `<button class="tool-back" type="button" data-tools-back>${escape(t("tools-back-short"))}</button>
    <div class="tool-detail-heading">
      <div><h4>${escape(server.id)}</h4><p>${escape(server.transport)} · ${tools.length} ${escape(t("tools-tools"))} · ${escape(status)}</p></div>
      <div class="tool-server-actions"><button class="provider-install" type="button" data-tool-toggle="${escape(server.id)}" data-tool-enabled="${server.enabled ? "false" : "true"}">${escape(action)}</button><button class="provider-install tool-server-remove" type="button" data-tool-remove="${escape(server.id)}">${escape(t("tools-install-remove"))}</button></div>
    </div>
    <div class="tool-detail-list">${cards}</div>`;
}

function mcpMarketMarkup() {
  return `<button class="tool-back" type="button" data-tools-back>${escape(t("tools-back-short"))}</button>
    <div class="tool-detail-heading">
      <div><h4>${escape(t("tools-market-title"))}</h4><p>${escape(t("tools-market-lead"))}</p></div>
      <span class="settings-value" id="tools-market-count"></span>
    </div>
    <input class="tools-market-search" id="tools-market-search" type="search" autocomplete="off" spellcheck="false" placeholder="${escape(t("tools-market-search"))}" aria-label="${escape(t("tools-market-search-label"))}" value="${escape(state.toolsMarketQuery)}"/>
    <div class="tools-market-results" id="tools-market-results"></div>
    <details class="tool-manual" id="tool-install-card">
      <summary>${escape(t("tools-manual-title"))}</summary>
      <p>${escape(t("tools-install-lead"))}</p>
      <div class="tool-install-fields">
        <label><span>${escape(t("tools-install-id"))}</span><input id="tool-install-id" placeholder="filesystem" autocomplete="off" spellcheck="false"/></label>
        <label><span>${escape(t("tools-install-package"))}</span><input id="tool-install-package" placeholder="@modelcontextprotocol/server-filesystem@2.4.0" autocomplete="off" spellcheck="false"/></label>
        <label><span>${escape(t("tools-install-args"))}</span><input id="tool-install-args" placeholder="--read-only /Users/you/Documents" autocomplete="off" spellcheck="false"/></label>
      </div>
      <div class="memory-tool-row tool-install-actions">
        <button class="secondary" type="button" id="tool-install-probe">${escape(t("tools-install-probe"))}</button>
        <button class="primary" type="button" id="tool-install-confirm">${escape(t("tools-install-confirm"))}</button>
      </div>
      <div class="tool-install-tools" id="tool-install-tools"></div>
    </details>`;
}

function marketDetailMarkup(entry) {
  const inputs = (Array.isArray(entry.inputs) ? entry.inputs : []).map((input) => {
    const hint = input.hint ? `<small>${escape(registryText(input.hint))}</small>` : "";
    if ((input.kind ?? "text") === "toggle") {
      return `<label class="tool-toggle"><input type="checkbox" data-market-input="${escape(input.key)}" ${input.defaultChecked ? "checked" : ""}/><span>${escape(registryText(input.label))}</span></label>`;
    }
    return `<label><span>${escape(registryText(input.label))}${input.required ? ` <em>${escape(t("tools-param-required"))}</em>` : ""}</span><input type="text" data-market-input="${escape(input.key)}" placeholder="${escape(input.placeholder || "")}" autocomplete="off" spellcheck="false"/>${hint}</label>`;
  }).join("");
  return `<button class="tool-back" type="button" data-tools-back>${escape(t("tools-back-short"))}</button>
    <div class="tool-detail-heading">
      <div><h4>${escape(registryText(entry.name))}</h4><p>${escape(t(`tools-vendor-${entry.vendor}`))} · <code>${escape(entry.package)}</code></p></div>
    </div>
    <p class="tool-market-summary">${escape(registryText(entry.summary))}</p>
    ${entry.docs ? `<p class="tool-docs"><a href="${escape(entry.docs)}" target="_blank" rel="noreferrer">${escape(t("tools-market-docs"))}</a></p>` : ""}
    <div class="tool-install-fields">${inputs}</div>
    <div class="memory-tool-row tool-install-actions">
      <button class="secondary" type="button" id="tool-market-probe">${escape(t("tools-install-probe"))}</button>
      <button class="primary" type="button" id="tool-market-install">${escape(t("tools-install-confirm"))}</button>
    </div>
    <div class="tool-install-tools" id="tool-market-probe-tools"></div>`;
}

function skillMarketMarkup() {
  return `<button class="tool-back" type="button" data-tools-back>${escape(t("tools-back-short"))}</button>
    <div class="tool-detail-heading">
      <div><h4>${escape(t("skills-market-title"))}</h4><p>${escape(t("skills-market-lead"))}</p></div>
      <span class="settings-value" id="skills-market-count"></span>
    </div>
    <input class="tools-market-search" id="skills-market-search" type="search" autocomplete="off" spellcheck="false" placeholder="${escape(t("skills-market-search"))}" aria-label="${escape(t("skills-market-search-label"))}" value="${escape(state.skillsMarketQuery)}"/>
    <div class="tools-market-results" id="skills-market-results"></div>`;
}

function isSkillInstalled(name) {
  return (state.toolsCatalog?.skills ?? []).some((skill) => skill.name === name);
}

function isManagedSkillPath(path) {
  const root = (state.toolsCatalog?.skillRoots ?? [])[0];
  return typeof root === "string" && typeof path === "string" && path.startsWith(`${root}/`);
}

function skillEntryMarkup(entry) {
  const installed = isSkillInstalled(entry.name);
  const tools = Array.isArray(entry.allowedTools) && entry.allowedTools.length > 0
    ? `<p class="tool-skill-meta">${escape(t("tools-skill-allowed"))}: ${entry.allowedTools.map((tool) => `<code>${escape(tool)}</code>`).join(" ")}</p>`
    : "";
  return `<button class="tool-back" type="button" data-tools-back>${escape(t("tools-back-short"))}</button>
    <div class="tool-detail-heading">
      <div><h4>${escape(entry.name)}</h4><p>${escape(registryText(entry.category))} · ${escape(t("tools-skill-source-builtin"))}</p></div>
    </div>
    <p class="tool-market-summary">${escape(registryText(entry.summary))}</p>
    ${tools}
    <div class="tool-skill-body">${richText(entry.body)}</div>
    <div class="memory-tool-row tool-install-actions">
      ${installed
        ? `<button class="provider-install" type="button" data-skill-detail="${escape(entry.name)}">${escape(t("tools-market-view-installed"))}</button>`
        : `<button class="primary" type="button" id="skill-market-install" data-skill-install="${escape(entry.name)}">${escape(t("tools-skill-install"))}</button>`}
    </div>`;
}

function skillDetailMarkup(view) {
  const detail = state.skillDetails.get(view.name);
  const back = `<button class="tool-back" type="button" data-tools-back>${escape(t("tools-back-short"))}</button>`;
  if (detail === undefined || detail.status === "loading") {
    return `${back}<p class="memory-empty">${escape(t("tools-skill-detail-loading"))}</p>`;
  }
  if (detail.status === "error") {
    return `${back}<p class="memory-empty">${escape(detail.error)}</p>`;
  }
  const skill = detail.skill;
  const allowed = Array.isArray(skill.allowedTools) && skill.allowedTools.length > 0
    ? `<p class="tool-skill-meta">${escape(t("tools-skill-allowed"))}: ${skill.allowedTools.map((tool) => `<code>${escape(tool)}</code>`).join(" ")}</p>`
    : "";
  return `${back}
    <div class="tool-detail-heading">
      <div><h4>${escape(skill.name)}</h4><p>${escape(skill.path)}</p></div>
      ${isManagedSkillPath(skill.path) ? `<div class="tool-server-actions"><button class="provider-install tool-server-remove" type="button" data-skill-remove="${escape(skill.name)}">${escape(t("tools-skill-remove"))}</button></div>` : ""}
    </div>
    <p class="tool-market-summary">${escape(skill.description)}</p>
    ${allowed}
    <div class="tool-skill-body">${richText(skill.body)}</div>`;
}

function loadSkillDetail(name) {
  const cached = state.skillDetails.get(name);
  if (cached !== undefined) return;
  state.skillDetails.set(name, { status: "loading" });
  void api(`/api/skills/${encodeURIComponent(name)}`)
    .then((result) => { state.skillDetails.set(name, { status: "ready", skill: result.skill }); })
    .catch((error) => { state.skillDetails.set(name, { status: "error", error: error.message }); })
    .finally(() => {
      const top = currentToolsView();
      if (top?.kind === "skill" && top.name === name) renderToolsDetail();
    });
}

function renderToolsDetail(options = {}) {
  const list = $("tools-list-view");
  const host = $("tools-detail");
  if (!list || !host) return;
  const view = currentToolsView();
  if (view === undefined) {
    list.hidden = false;
    host.hidden = true;
    host.innerHTML = "";
    if (options.focus) document.querySelector('#tools-catalog [data-tools-market="mcp"]')?.focus();
    return;
  }
  let markup;
  if (view.kind === "server") {
    const server = (state.toolsCatalog?.servers ?? []).find((candidate) => candidate.id === view.id);
    if (server === undefined) {
      state.toolsStack = [];
      renderToolsDetail(options);
      return;
    }
    markup = serverDetailMarkup(server);
  } else if (view.kind === "mcp-market") {
    markup = mcpMarketMarkup();
  } else if (view.kind === "mcp-entry") {
    const entry = (state.toolsRegistry ?? []).find((candidate) => candidate.id === view.id);
    if (entry === undefined) {
      state.toolsStack.pop();
      renderToolsDetail(options);
      return;
    }
    markup = marketDetailMarkup(entry);
  } else if (view.kind === "skill-market") {
    markup = skillMarketMarkup();
  } else if (view.kind === "skill-entry") {
    const entry = (state.skillsRegistry ?? []).find((candidate) => candidate.name === view.name);
    if (entry === undefined) {
      state.toolsStack.pop();
      renderToolsDetail(options);
      return;
    }
    markup = skillEntryMarkup(entry);
  } else {
    markup = skillDetailMarkup(view);
  }
  list.hidden = true;
  host.hidden = false;
  host.innerHTML = markup;
  if (view.kind === "mcp-market") renderMarketResults();
  if (view.kind === "skill-market") renderSkillMarketResults();
  if (view.kind === "skill") loadSkillDetail(view.name);
  if (options.resetScroll) {
    const content = document.querySelector(".settings-content");
    if (content) content.scrollTop = 0;
  }
  if (options.focus) host.querySelector("[data-tools-back]")?.focus();
}

function openToolsView(view) {
  // Keep the list's reading position for the back control; a jump starts at the
  // top of its own page.
  // 为返回控件记住列表的阅读位置；跳转从自己的页面顶部开始。
  const content = document.querySelector(".settings-content");
  if (state.toolsStack.length === 0) state.toolsListScroll = content ? content.scrollTop : 0;
  state.toolsStack.push(view);
  state.toolsProbe = [];
  state.toolsProbed = false;
  renderToolsDetail({ resetScroll: true, focus: true });
}

function backToolsView() {
  if (state.toolsStack.length === 0) return;
  state.toolsStack.pop();
  state.toolsProbe = [];
  state.toolsProbed = false;
  renderToolsDetail({ resetScroll: true, focus: true });
  if (state.toolsStack.length === 0) {
    const content = document.querySelector(".settings-content");
    if (content) content.scrollTop = state.toolsListScroll ?? 0;
  }
}

function closeToolsView() {
  state.toolsStack = [];
  state.toolsProbe = [];
  state.toolsProbed = false;
  renderToolsDetail({ resetScroll: true, focus: true });
  const content = document.querySelector(".settings-content");
  if (content) content.scrollTop = state.toolsListScroll ?? 0;
}

function openToolsMarket(kind) {
  if (kind === "mcp") {
    openToolsView({ kind: "mcp-market" });
    if (!state.toolsMarketLoaded) void refreshToolsMarket();
    else renderMarketResults();
  } else {
    openToolsView({ kind: "skill-market" });
    if (!state.skillsMarketLoaded) void refreshSkillMarket();
    else renderSkillMarketResults();
  }
}

function readMarketInputs(entry) {
  const inputs = {};
  for (const input of Array.isArray(entry.inputs) ? entry.inputs : []) {
    const node = document.querySelector(`[data-market-input="${CSS.escape(input.key)}"]`);
    if (node === null) continue;
    inputs[input.key] = (input.kind ?? "text") === "toggle" ? node.checked : node.value;
  }
  return inputs;
}

function marketplaceEntry() {
  const view = currentToolsView();
  if (view?.kind !== "mcp-entry") return undefined;
  return (state.toolsRegistry ?? []).find((candidate) => candidate.id === view.id);
}

async function refreshToolsCatalog() {
  if (state.toolsLoading) return;
  state.toolsLoading = true;
  const host = $("tools-catalog");
  if (host && state.toolsCatalog === null) host.innerHTML = `<p class="memory-empty">${escape(t("tools-loading"))}</p>`;
  try {
    renderToolsCatalog(await api("/api/tools"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (host) host.innerHTML = `<p class="memory-empty">${escape(message)}</p>`;
  } finally {
    state.toolsLoading = false;
  }
}
async function toggleMcpServer(id, enabled) {
  const button = document.querySelector(`[data-tool-toggle="${CSS.escape(id)}"]`);
  if (button) button.disabled = true;
  try {
    const catalog = await api(`/api/tools/mcp/${encodeURIComponent(id)}/enabled`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
    renderToolsCatalog(catalog);
    announce(`${enabled ? t("tools-loaded-msg") : t("tools-unloaded-msg")} ${id}`);
  } catch (error) {
    if (button) button.disabled = false;
    announce(error.message, true);
  }
}
// A JSON array keeps arguments with spaces intact; anything else splits on
// whitespace, because a shell-style string is what an owner will type.
// JSON 数组保留带空格的参数；其余按空白切分，因为所有者会按 Shell 风格输入。
function parseArgsInput(value) {
  const text = String(value ?? "").trim();
  if (text.length === 0) return [];
  if (text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) return parsed;
    } catch {
      // A bracket that is not JSON is still a plausible argument; fall through.
      // 不是 JSON 的方括号仍是可能的参数；继续按空白切分。
    }
  }
  return text.split(/\s+/).filter((item) => item.length > 0);
}
function renderProbeTools(hostId = "tool-install-tools") {
  const host = $(hostId);
  if (!host) return;
  const tools = state.toolsProbe;
  if (tools.length === 0) {
    host.innerHTML = `<p class="memory-empty">${escape(t("tools-install-no-tools"))}</p>`;
    return;
  }
  const presets = ["read", "write", "network"]
    .map((risk) => `<button class="secondary" type="button" data-install-preset="${risk}">${escape(t(`tools-${risk}`))}</button>`)
    .join("");
  const options = ["external", "read", "write", "network"]
    .map((risk) => `<option value="${risk}">${escape(t(`tools-${risk}`))}</option>`)
    .join("");
  const rows = tools.map((tool) => {
    const meta = toolMeta(tool.description, tool.inputSchema);
    const params = meta.params.length > 0
      ? `<details class="tool-probe-params"><summary>${escape(t("tools-params-title"))} (${meta.params.length})</summary>${toolParamsTable(meta.params)}</details>`
      : "";
    return `<div class="tool-install-item"><div class="tool-install-row"><code>${escape(tool.name)}</code><select data-install-risk="${escape(tool.name)}" aria-label="${escape(tool.name)}">${options}</select><span class="tool-description">${escape(meta.summary)}</span></div>${params}</div>`;
  }).join("");
  host.innerHTML = `<div class="memory-tool-row tool-install-presets"><span>${escape(t("tools-install-risk"))}</span>${presets}</div>${rows}`;
  // A marketplace entry has one reviewed default risk; the owner can still
  // change any row. A manual package has no review, so every tool starts at
  // external and must be granted explicitly.
  // 市场条目有唯一一个已审查的默认风险，所有者仍可修改任意一行；手动包没有审查，
  // 因此每个工具从外部开始，必须显式授权。
  const defaultRisk = hostId === "tool-market-probe-tools"
    ? marketplaceEntry()?.defaultRisk ?? "external"
    : "external";
  for (const select of host.querySelectorAll("[data-install-risk]")) select.value = defaultRisk;
}
async function probeInstall() {
  const spec = $("tool-install-package")?.value.trim() ?? "";
  if (spec.length === 0) {
    announce(t("tools-install-missing"), true);
    return;
  }
  const button = $("tool-install-probe");
  const host = $("tool-install-tools");
  if (!beginBusy(button)) {
    announce(t("tools-install-probing"), true);
    return;
  }
  if (host) host.innerHTML = `<p class="memory-empty">${escape(t("tools-install-probing"))}</p>`;
  try {
    const result = await api("/api/tools/probe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ package: spec, args: parseArgsInput($("tool-install-args")?.value) }),
    });
    state.toolsProbe = Array.isArray(result.tools) ? result.tools : [];
    state.toolsProbed = true;
    renderProbeTools("tool-install-tools");
  } catch (error) {
    state.toolsProbe = [];
    state.toolsProbed = false;
    if (host) host.innerHTML = `<p class="memory-empty">${escape(error.message)}</p>`;
  } finally {
    endBusy(button);
  }
}
async function probeMarketEntry() {
  const entry = marketplaceEntry();
  if (entry === undefined) return;
  const button = $("tool-market-probe");
  const host = $("tool-market-probe-tools");
  if (!beginBusy(button)) {
    announce(t("tools-install-probing"), true);
    return;
  }
  if (host) host.innerHTML = `<p class="memory-empty">${escape(t("tools-install-probing"))}</p>`;
  try {
    const result = await api("/api/tools/probe-registry", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entryId: entry.id, inputs: readMarketInputs(entry) }),
    });
    state.toolsProbe = Array.isArray(result.tools) ? result.tools : [];
    state.toolsProbed = true;
    renderProbeTools("tool-market-probe-tools");
  } catch (error) {
    state.toolsProbe = [];
    state.toolsProbed = false;
    if (host) host.innerHTML = `<p class="memory-empty">${escape(error.message)}</p>`;
  } finally {
    endBusy(button);
  }
}
function resetInstallForm() {
  state.toolsProbe = [];
  state.toolsProbed = false;
  for (const id of ["tool-install-id", "tool-install-package", "tool-install-args"]) {
    const input = $(id);
    if (input) input.value = "";
  }
  const host = $("tool-install-tools");
  if (host) host.innerHTML = "";
}
async function installMcpServerFromUi() {
  const id = $("tool-install-id")?.value.trim() ?? "";
  const spec = $("tool-install-package")?.value.trim() ?? "";
  if (id.length === 0 || spec.length === 0) {
    announce(t("tools-install-missing"), true);
    return;
  }
  const selects = [...document.querySelectorAll("#tool-install-tools [data-install-risk]")];
  if (!state.toolsProbed) {
    announce(t("tools-install-probe-first"), true);
    return;
  }
  if (selects.length === 0) {
    announce(t("tools-install-no-tools"), true);
    return;
  }
  const tools = selects.map((select) => ({ name: select.dataset.installRisk, risk: select.value }));
  const external = tools.filter((tool) => tool.risk === "external").length;
  const message = t("tools-install-confirm-body")
    .replace("{package}", spec)
    .replace("{count}", String(tools.length))
    .replace("{external}", String(external));
  if (!(await confirmDialog(message, t("tools-install-confirm")))) return;
  const button = $("tool-install-confirm");
  if (!beginBusy(button)) {
    announce(t("tools-install-busy"), true);
    return;
  }
  try {
    const catalog = await api("/api/tools/install", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id,
        package: spec,
        args: parseArgsInput($("tool-install-args")?.value),
        tools,
        acknowledgeInstall: true,
      }),
    });
    renderToolsCatalog(catalog);
    resetInstallForm();
    void refreshToolsMarket(state.toolsMarketQuery);
    announce(`${t("tools-install-success")} ${id}`);
  } catch (error) {
    announce(error.message, true);
  } finally {
    endBusy(button);
  }
}
function marketEntryFor(id) {
  return (state.toolsRegistry ?? []).find((entry) => entry.id === id)
    ?? (state.toolsMarketResults ?? []).find((entry) => entry.id === id);
}

/** An installed entry opens the server's own tools, load switch and remove control. 已安装条目打开服务器自己的工具、加载开关与移除控件。 */
function openMarketManagement(id) {
  const server = (state.toolsCatalog?.servers ?? []).find((candidate) => candidate.id === id);
  if (server === undefined) {
    announce(t("tools-market-error"), true);
    return;
  }
  openToolsView({ kind: "server", id });
}

/**
 * A card install for an entry with no required input: one click, one confirm,
 * then the same probe and atomic install the detail page uses. The reviewed
 * default risk makes the installed server usable instead of nine tools refused
 * as external. An entry that needs a directory or another value still opens the
 * install page, because the value cannot be guessed.
 * 无需必填输入的市场卡片直装：一次点击、一次确认，然后走详情页同一套探测与原子安装。
 * 已审查的默认风险让装好的服务器可用，而不是九个被当作外部拒绝的工具。需要目录或其他
 * 值的条目仍打开安装页，因为这些值无法猜测。
 */
async function installMarketCard(button) {
  const entry = marketEntryFor(button.dataset.marketInstallCard);
  if (entry === undefined) return;
  const needsInput = (Array.isArray(entry.inputs) ? entry.inputs : []).some((input) => input.required === true);
  if (needsInput) {
    openToolsView({ kind: "mcp-entry", id: entry.id });
    return;
  }
  if (!beginBusy(button)) {
    announce(t("tools-install-busy"), true);
    return;
  }
  try {
    const risk = ["read", "write", "network", "external"].includes(entry.defaultRisk) ? entry.defaultRisk : "external";
    const message = t("tools-market-direct-body")
      .replace("{name}", registryText(entry.name))
      .replace("{risk}", t(`tools-${risk}`));
    if (!(await confirmDialog(message, t("tools-install-confirm")))) return;
    announce(t("tools-install-probing"));
    const probed = await api("/api/tools/probe-registry", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entryId: entry.id, inputs: {} }),
    });
    const tools = Array.isArray(probed.tools) ? probed.tools : [];
    if (tools.length === 0) {
      announce(t("tools-install-no-tools"), true);
      return;
    }
    const catalog = await api("/api/tools/install-registry", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        entryId: entry.id,
        inputs: {},
        tools: tools.map((tool) => ({ name: tool.name, risk })),
        acknowledgeInstall: true,
      }),
    });
    renderToolsCatalog(catalog);
    await refreshToolsMarket(state.toolsMarketQuery);
    announce(`${t("tools-install-success")} ${entry.id}`);
  } catch (error) {
    announce(error.message, true);
  } finally {
    endBusy(button);
  }
}

async function installFromMarket() {
  const entry = marketplaceEntry();
  if (entry === undefined) return;
  const selects = [...document.querySelectorAll("#tool-market-probe-tools [data-install-risk]")];
  if (!state.toolsProbed) {
    announce(t("tools-install-probe-first"), true);
    return;
  }
  if (selects.length === 0) {
    announce(t("tools-install-no-tools"), true);
    return;
  }
  const tools = selects.map((select) => ({ name: select.dataset.installRisk, risk: select.value }));
  const external = tools.filter((tool) => tool.risk === "external").length;
  const message = t("tools-install-confirm-body")
    .replace("{package}", entry.package)
    .replace("{count}", String(tools.length))
    .replace("{external}", String(external));
  if (!(await confirmDialog(message, t("tools-install-confirm")))) return;
  const button = $("tool-market-install");
  if (!beginBusy(button)) {
    announce(t("tools-install-busy"), true);
    return;
  }
  try {
    const catalog = await api("/api/tools/install-registry", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        entryId: entry.id,
        inputs: readMarketInputs(entry),
        tools,
        acknowledgeInstall: true,
      }),
    });
    renderToolsCatalog(catalog);
    // Return to the market so another server can be installed; the card now
    // carries the installed badge.
    // 回到市场以便继续安装其他服务器；卡片此时带已安装徽章。
    state.toolsStack.pop();
    renderToolsDetail({ resetScroll: true, focus: true });
    void refreshToolsMarket(state.toolsMarketQuery);
    announce(`${t("tools-install-success")} ${entry.id}`);
  } catch (error) {
    announce(error.message, true);
  } finally {
    endBusy(button);
  }
}
async function installSkillFromUi(name) {
  const root = (state.toolsCatalog?.skillRoots ?? [])[0] ?? "";
  const path = `${root}/${name}/SKILL.md`;
  const message = t("tools-skill-install-body").replace("{name}", name).replace("{path}", path);
  if (!(await confirmDialog(message, t("tools-skill-install")))) return;
  const button = document.querySelector(`[data-skill-install="${CSS.escape(name)}"]`);
  if (!beginBusy(button)) {
    announce(t("tools-install-busy"), true);
    return;
  }
  try {
    const catalog = await api("/api/skills/install", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, acknowledgeInstall: true }),
    });
    state.skillDetails.delete(name);
    renderToolsCatalog(catalog);
    void refreshSkillMarket(state.skillsMarketQuery);
    renderToolsDetail();
    announce(`${t("tools-skill-install-success")} ${name}`);
  } catch (error) {
    announce(error.message, true);
  } finally {
    endBusy(button);
  }
}
async function removeSkillFromUi(name) {
  const detail = state.skillDetails.get(name);
  const path = detail?.skill?.path ?? name;
  const message = t("tools-skill-remove-body").replace("{name}", name).replace("{path}", path);
  if (!(await confirmDialog(message, t("tools-skill-remove")))) return;
  try {
    const catalog = await api(`/api/skills/${encodeURIComponent(name)}`, { method: "DELETE" });
    state.skillDetails.delete(name);
    renderToolsCatalog(catalog);
    void refreshSkillMarket(state.skillsMarketQuery);
    closeToolsView();
    announce(`${t("tools-skill-remove-success")} ${name}`);
  } catch (error) {
    announce(error.message, true);
  }
}
async function removeMcpServerFromUi(id) {
  const message = t("tools-install-remove-body").replace("{id}", id);
  if (!(await confirmDialog(message, t("tools-install-remove")))) return;
  const fromDetail = currentToolsView()?.kind === "server" && currentToolsView().id === id;
  try {
    const catalog = await api(`/api/tools/mcp/${encodeURIComponent(id)}`, { method: "DELETE" });
    renderToolsCatalog(catalog);
    // The catalog refresh already returns to the list when its server vanished;
    // closeToolsView restores the list's reading position in either case.
    // 目录刷新在服务器消失时已回到列表；closeToolsView 在两种情况下都恢复列表的阅读位置。
    if (fromDetail) closeToolsView();
    announce(`${t("tools-install-removed")} ${id}`);
  } catch (error) {
    announce(error.message, true);
  }
}

function modelPlatformMonogram(id) {
  return ({ codex: "C", claude: "A", gemini: "G", kimi: "K", glm: "Z", magpie: "M" })[id] || String(id || "?").slice(0, 1).toUpperCase();
}

function modelsApiFormMarkup(platform) {
  const form = state.providerForm;
  const preset = state.modelProviders.find((provider) => provider.id === form.providerId);
  if (!preset) return "";
  const discovered = Array.isArray(form.models) ? form.models : [];
  return `<form class="provider-connect-form models-form" id="provider-connect-form" data-provider-form="${escape(preset.id)}">
    <div class="models-detail__head">
      <div><b>用 API Key 连接 ${escape(preset.name)}</b><small>${escape(preset.description || "")}${preset.keyUrl ? ` · <a class="models-link" href="${escape(preset.keyUrl)}" target="_blank" rel="noreferrer">打开控制台</a>` : ""}</small></div>
      <button class="models-link" type="button" data-api-close>关闭</button>
    </div>
    <div class="models-form__grid">
      <label>API Key<input id="provider-api-key" type="password" autocomplete="off" placeholder="${escape(preset.keyLabel || "粘贴 API Key")}" value="${escape(form.apiKey || "")}" /></label>
      <label>API 地址<input id="provider-base-url" type="url" value="${escape(form.baseUrl || preset.baseUrl || "")}" placeholder="https://api.example.com" ${preset.needsBaseUrl ? "required" : ""} /></label>
      <label class="models-form__wide">模型（可选）<input id="provider-model" list="provider-model-options" placeholder="留空自动使用获取到的第一个模型" value="${escape(form.model || "")}" /><datalist id="provider-model-options">${discovered.map((model) => `<option value="${escape(model.id)}">${escape(model.label || model.id)}</option>`).join("")}</datalist></label>
    </div>
    ${discovered.length ? `<label class="provider-model-select">选择模型<select id="provider-model-select" aria-label="选择模型"><option value="">自动使用第一个模型</option>${discovered.map((model) => `<option value="${escape(model.id)}">${escape(model.label || model.id)}</option>`).join("")}</select></label>` : ""}
    <div class="models-form__actions">
      <button class="models-btn models-btn--primary" id="provider-connect-submit" type="submit" ${form.busy ? "disabled" : ""}>${form.busy ? "正在连接…" : "连接并设为当前"}</button>
      <button class="models-btn models-btn--secondary" type="button" data-provider-discover ${form.busy ? "disabled" : ""}>获取模型列表</button>
      ${form.error ? `<span class="provider-form-message is-error" role="alert">${escape(form.error)}</span>` : ""}
      ${form.success ? `<span class="provider-form-message is-success" role="status">${escape(form.success)}</span>` : ""}
    </div>
  </form>`;
}

function modelsMagpieDetailMarkup(gateway) {
  const endpoint = state.modelMagpieEndpoint || gateway?.endpoint || "http://127.0.0.1:3425";
  return `<div class="models-detail">
    <div class="models-detail__head">
      <div><b>自定义 Magpie 端点</b><small>默认读取本机 Magpie（http://127.0.0.1:3425）；也可以填写远程或带 Key 的 Magpie 地址。</small></div>
      <button class="models-link" type="button" data-magpie-toggle>取消</button>
    </div>
    <div class="models-form__grid">
      <label>Magpie API 地址<input id="magpie-api-url" type="url" value="${escape(endpoint)}" /></label>
      <label>API Key（可选）<input id="magpie-api-key" type="password" autocomplete="off" placeholder="本机 Magpie 可留空" value="${escape(state.modelMagpieKey || "")}" /></label>
    </div>
    <div class="models-form__actions">
      <button class="models-btn models-btn--primary" type="button" data-magpie-import>导入这个 Magpie</button>
    </div>
  </div>`;
}

/** Short owner-facing model name: gateway display name, else the last id segment. 面向所有者的短模型名：网关显示名，否则取模型 ID 最后一段。 */
function shortModelName(model, gatewayModels = []) {
  const raw = String(model || "").trim();
  if (!raw) return "";
  const match = (gatewayModels || []).find((entry) => entry && entry.id === raw);
  const display = typeof match?.name === "string" ? match.name.trim() : "";
  if (display && display !== raw) return display;
  const option = (state.modelOptions || []).find((entry) => entry && (entry.id === raw || entry.reference === raw));
  const label = typeof option?.label === "string" ? option.label.trim() : "";
  if (label && label !== raw) return label;
  const segments = raw.split("/").filter(Boolean);
  return segments.length > 0 ? segments[segments.length - 1] : raw;
}

function renderModelsPage() {
  const host = $("models-page");
  if (!host) return;
  const platforms = Array.isArray(state.modelAccounts) ? state.modelAccounts : [];
  const profiles = Array.isArray(state.config?.config?.modelProfiles) ? state.config.config.modelProfiles : [];
  const gateway = state.gateways.find((candidate) => candidate.id === "magpie");
  const mainAgentModel = state.config?.config?.mainAgentModel || "";
  const exposedModels = (gateway?.models || []).filter((model) => model.compatible !== false);
  const signature = JSON.stringify([
    platforms,
    profiles,
    mainAgentModel,
    state.modelOptions,
    state.providerForm,
    state.modelMagpieOpen,
    state.modelMagpiePick,
    state.modelAccountsLoaded,
    state.modelAccountsLoading,
    state.modelAccountBusy,
    state.modelAccountNotice,
    gateway ? { running: gateway.running, installed: gateway.installed, endpoint: gateway.endpoint, modelCount: gateway.modelCount, models: exposedModels.map((model) => [model.id, model.name]) } : null,
    state.locale,
  ]);
  if (state.signatures.modelsPage === signature) return;
  state.signatures.modelsPage = signature;
  const previousFocus = document.activeElement instanceof HTMLElement && host.contains(document.activeElement) ? document.activeElement : null;
  const previousFocusId = previousFocus?.id ?? "";
  const previousFocusAttr = previousFocus === null
    ? undefined
    : ["data-official-login", "data-subscription-import", "data-account-import", "data-api-platform", "data-magpie-import", "data-magpie-toggle", "data-switch-model", "data-provider-discover", "data-api-close", "data-copy-text", "data-api-tutorial", "data-magpie-select-apply"].find((name) => previousFocus.hasAttribute(name));
  const previousFocusValue = previousFocusAttr === undefined ? "" : previousFocus?.getAttribute(previousFocusAttr) ?? "";
  const loading = !state.modelAccountsLoaded && state.modelAccountsLoading;
  const busy = state.modelAccountBusy || "";
  const mainProfiles = profiles.filter((profile) => profile.enabled !== false && (profile.uses === undefined || profile.uses.length === 0 || profile.uses.includes("main")));
  const activeProfile = mainProfiles[0];
  const activeProfileId = activeProfile?.id || "";
  const currentModelName = shortModelName(mainAgentModel, gateway?.models || []);
  const rows = [];
  for (const platform of platforms) {
    const detection = platform.detection || {};
    const subscription = detection.subscription || {};
    const profile = profiles.find((entry) => entry.id === platform.id);
    const connected = profile !== undefined;
    const isCurrent = Boolean(profile && activeProfileId === profile.id);
    const apiOpen = state.providerForm.platform === platform.id;
    const statusTone = isCurrent ? "is-current" : connected ? "is-connected" : subscription.detected ? "is-detected" : "is-idle";
    const statusLabel = isCurrent ? "当前使用" : connected ? "已连接" : "未连接";
    const statusMeta = connected ? (profile.model || "") : subscription.detected ? "官方账号已登录" : "";
    const loginUrl = typeof platform.loginUrl === "string" ? platform.loginUrl : "";
    const officialLoginButton = loginUrl.length > 0
      ? `<button class="models-btn models-btn--secondary" type="button" data-official-login="${escape(platform.id)}" data-login-url="${escape(loginUrl)}" aria-label="打开 ${escape(platform.name)} 官方登录">打开官方登录</button>`
      : "";
    const subscriptionImportable = subscription.detected && subscription.importable !== false;
    const subscriptionImportButton = subscriptionImportable
      ? `<button class="models-btn models-btn--secondary" type="button" data-subscription-import="${escape(platform.id)}" ${busy === platform.id ? "disabled" : ""} aria-label="导入 ${escape(platform.name)} 官方订阅账号">${busy === platform.id ? "正在导入…" : "导入订阅账号"}</button>`
      : "";
    const accountActions = [officialLoginButton, subscriptionImportButton].filter(Boolean).join("");
    const subscriptionLine = subscription.detected
      ? `<div class="models-account-line"><i class="models-dot is-ok"></i><span>已登录官方账号</span></div>`
      : `<div class="models-account-line"><i class="models-dot"></i><span class="models-muted">未登录官方账号</span></div>`;
    const subscriptionMeta = subscription.detected
      ? [subscription.account, subscription.source].filter(Boolean).join(" · ")
      : [subscription.detail, platform.loginHint].filter(Boolean).join(" · ");
    const accountCell = `${subscriptionLine}
      ${accountActions ? `<div class="models-actions">${accountActions}</div>` : ""}
      <div class="models-command-row"><code class="models-code">${escape(platform.loginCommand)}</code><button class="models-link" type="button" data-copy-text="${escape(platform.loginCommand)}">复制</button></div>
      ${subscriptionMeta ? `<span class="models-account-meta" title="${escape(subscriptionMeta)}">${escape(subscriptionMeta)}</span>` : ""}
      ${subscription.detected && subscription.importable === false && subscription.reason ? `<span class="models-account-note" title="${escape(subscription.reason)}">${escape(subscription.reason)}</span>` : ""}`;
    const apiConfig = detection.detected ? detection : null;
    const apiConfigMeta = apiConfig === null ? "" : [apiConfig.account, apiConfig.source].filter(Boolean).join(" · ");
    const apiCell = `<div class="models-actions"><button class="models-btn models-btn--secondary${apiOpen ? " is-open" : ""}" type="button" data-api-platform="${escape(platform.id)}" aria-expanded="${apiOpen}">API Key</button><a class="models-link" href="#models-guide-${escape(platform.id)}" data-api-tutorial="${escape(platform.id)}">教程</a></div>
      ${apiConfig === null
        ? ""
        : `<div class="models-api-config"><span class="models-account-meta" title="${escape(apiConfigMeta)}">本机配置：${escape(apiConfig.account || platform.name)}</span><button class="models-link" type="button" data-account-import="${escape(platform.id)}" ${busy === platform.id ? "disabled" : ""} aria-label="导入 ${escape(platform.name)} 本机配置">${busy === platform.id ? "正在导入…" : "导入本机配置"}</button></div>`}`;
    rows.push(`<tr class="models-row${isCurrent ? " is-current" : ""}" data-platform="${escape(platform.id)}">
      <td class="models-platform"><div class="models-platform__inner"><span class="models-monogram">${escape(modelPlatformMonogram(platform.id))}</span><span class="models-platform__copy"><strong>${escape(platform.name)}</strong><small>${escape(platform.vendor)} · ${escape(platform.accountName)}</small></span></div></td>
      <td class="models-account" data-label="订阅登录"><div class="models-account__inner">${accountCell}</div></td>
      <td class="models-api" data-label="API 导入"><div class="models-api__inner">${apiCell}</div></td>
      <td class="models-status" data-label="状态"><div class="models-status__inner"><span class="models-status__line ${statusTone}"><i class="models-dot"></i>${escape(statusLabel)}</span>${statusMeta ? `<span class="models-status__meta">${escape(statusMeta)}</span>` : ""}</div></td>
    </tr>`);
    if (apiOpen) {
      rows.push(`<tr class="models-row-detail"><td colspan="4"><div class="models-detail">${modelsApiFormMarkup(platform)}</div></td></tr>`);
    }
  }
  const magpieProfile = profiles.find((entry) => entry.id === "magpie");
  const magpieConnected = magpieProfile !== undefined;
  const magpieCurrent = Boolean(magpieProfile && activeProfileId === "magpie");
  const magpieTone = magpieCurrent ? "is-current" : magpieConnected ? "is-connected" : gateway?.running ? "is-detected" : "is-idle";
  const magpieLabel = magpieCurrent ? "当前使用" : magpieConnected ? "已连接" : gateway?.running ? "网关在线" : gateway?.installed ? "已安装" : "未检测到";
  const magpieStatusText = gateway?.running ? `运行中 · ${exposedModels.length || gateway.modelCount || 0} 个模型` : gateway?.installed ? "已安装，等待启动" : "未检测到本机 Magpie";
  rows.push(`<tr class="models-row${magpieCurrent ? " is-current" : ""}" data-platform="magpie">
    <td class="models-platform"><div class="models-platform__inner"><span class="models-monogram">M</span><span class="models-platform__copy"><strong>Magpie</strong><small>本机网关 · API 直连</small></span></div></td>
    <td class="models-account" data-label="订阅登录"><div class="models-account__inner"><div class="models-account-line"><i class="models-dot ${gateway?.running ? "is-ok" : ""}"></i><span>${escape(magpieStatusText)}</span></div><span class="models-account-meta">${escape(gateway?.endpoint || "http://127.0.0.1:3425")}</span></div></td>
    <td class="models-api" data-label="API 导入"><div class="models-actions"><button class="models-btn models-btn--secondary" type="button" data-magpie-import ${busy === "magpie" ? "disabled" : ""}>${busy === "magpie" ? "正在导入…" : magpieConnected ? "重新导入 Magpie" : "直接导入 Magpie"}</button><button class="models-link" type="button" data-magpie-toggle>自定义端点</button></div></td>
    <td class="models-status" data-label="状态"><div class="models-status__inner"><span class="models-status__line ${magpieTone}"><i class="models-dot"></i>${escape(magpieLabel)}</span>${magpieConnected ? `<span class="models-status__meta">${escape(magpieProfile.model || "")}</span>` : ""}</div></td>
  </tr>`);
  if (state.modelMagpieOpen) {
    rows.push(`<tr class="models-row-detail"><td colspan="4"><div class="models-detail">${modelsMagpieDetailMarkup(gateway)}</div></td></tr>`);
  }
  const guides = platforms.map((platform) => {
    const api = platform.api || {};
    const steps = Array.isArray(api.steps) ? api.steps : [];
    return `<article class="models-guide" id="models-guide-${escape(platform.id)}" data-guide="${escape(platform.id)}">
      <header class="models-guide__head"><span class="models-monogram models-monogram--sm">${escape(modelPlatformMonogram(platform.id))}</span><div><h4>${escape(platform.name)} API</h4><p>${escape(api.name || "")}${api.keyUrl ? ` · <a class="models-link" href="${escape(api.keyUrl)}" target="_blank" rel="noreferrer">获取 ${escape(api.keyLabel || "API Key")}</a>` : ""}</p></div></header>
      <ol class="models-steps">${steps.map((step) => `<li>${escape(step)}</li>`).join("")}</ol>
      <div class="models-endpoint"><span>接口地址</span><code class="models-code">${escape(api.baseUrl || "")}</code><button class="models-link" type="button" data-copy-text="${escape(api.baseUrl || "")}">复制</button></div>
    </article>`;
  }).join("");
  const gatewayPickerVisible = Boolean(gateway?.running && exposedModels.length);
  const gatewayEndpoint = (gateway?.endpoint || "").replace(/\/+$/, "");
  const legacyGatewayCurrent = mainProfiles.length === 0
    && mainAgentModel.length > 0
    && exposedModels.some((model) => model.id === mainAgentModel)
    && (state.config?.config?.mainAgentBaseUrl || "").replace(/\/+$/, "") === gatewayEndpoint;
  const gatewayCurrent = gatewayPickerVisible && (mainProfiles.length === 0 ? legacyGatewayCurrent : activeProfileId === "magpie");
  const gatewayCurrentModel = activeProfileId === "magpie" ? (activeProfile?.model || "") : (legacyGatewayCurrent ? mainAgentModel : "");
  const pickedGatewayModel = exposedModels.some((model) => model.id === state.modelMagpiePick) ? state.modelMagpiePick : "";
  const gatewaySelection = pickedGatewayModel || (exposedModels.some((model) => model.id === mainAgentModel) ? mainAgentModel : exposedModels[0]?.id || "");
  const gatewayNeedsApply = !gatewayCurrent || (gatewaySelection.length > 0 && gatewaySelection !== gatewayCurrentModel);
  const sourceRows = profiles.filter((profile) => !(gatewayPickerVisible && profile.id === "magpie")).map((profile) => {
    const isCurrent = activeProfileId === profile.id;
    const modelCount = Array.isArray(profile.models) ? profile.models.length : 1;
    return `<button class="models-source${isCurrent ? " is-current" : ""}" type="button" data-switch-model="profile::${escape(profile.id)}::${escape(profile.model || "")}" aria-current="${isCurrent}">
      <span class="models-monogram models-monogram--sm">${escape(modelPlatformMonogram(profile.id))}</span>
      <span class="models-source__copy"><strong>${escape(profile.label || profile.id)}</strong><small>${escape(profile.model || "")}${modelCount > 1 ? ` · ${modelCount} 个模型` : ""}</small></span>
      <span class="models-source__state">${isCurrent ? "当前" : "切换"}</span>
    </button>`;
  }).join("");
  const magpieSource = gatewayPickerVisible
    ? `<div class="models-source models-source--magpie${gatewayCurrent ? " is-current" : ""}" aria-current="${gatewayCurrent}"><span class="models-monogram models-monogram--sm">M</span><span class="models-source__copy"><strong>Magpie 网关</strong><small>${exposedModels.length} 个模型</small></span><div class="models-source__actions"><select id="models-magpie-select" aria-label="选择 Magpie 模型">${exposedModels.map((model) => `<option value="${escape(model.id)}" ${model.id === gatewaySelection ? "selected" : ""}>${escape(model.name || model.id)}</option>`).join("")}</select>${gatewayNeedsApply ? `<button class="models-btn models-btn--secondary" type="button" data-magpie-select-apply>设为当前</button>` : `<span class="models-source__state">当前</span>`}</div></div>`
    : "";
  const loadingRows = loading && platforms.length === 0
    ? `<tr class="models-row models-row--skeleton"><td colspan="4"><span class="models-skeleton"></span></td></tr>`.repeat(3)
    : "";
  host.innerHTML = `<section class="models-page" aria-labelledby="models-title">
    <header class="models-header">
      <div class="models-header__copy">
        <span class="c-eyebrow">订阅 · API · 本机</span>
        <h2 id="models-title">模型接入</h2>
      </div>
      <div class="models-current" aria-live="polite">
        <span class="models-current__label">当前模型</span>
        <strong class="models-current__name" title="${escape(mainAgentModel)}">${escape(currentModelName || "未设置模型")}</strong>
      </div>
    </header>
    ${state.modelAccountNotice ? `<div class="models-alert" role="status">${escape(state.modelAccountNotice)}</div>` : ""}
    <section class="models-section" aria-labelledby="models-platforms-title">
      <div class="models-section__head"><h3 id="models-platforms-title">平台</h3></div>
      <div class="models-table-wrap">
        <table class="models-table">
          <colgroup><col class="models-col--platform"><col class="models-col--account"><col class="models-col--api"><col class="models-col--status"></colgroup>
          <thead><tr><th>平台</th><th>订阅登录</th><th>API 导入</th><th>状态</th></tr></thead>
          <tbody>${loadingRows}${rows.join("")}</tbody>
        </table>
      </div>
    </section>
    <section class="models-section" id="models-api-tutorial" aria-labelledby="models-tutorial-title">
      <div class="models-section__head"><h3 id="models-tutorial-title">API 接入教程</h3><p>每家平台都可以用 API Key 接入；打开控制台创建 Key 后粘贴到上方的 API Key 表单。</p></div>
      <div class="models-tutorial-grid">${guides || `<p class="models-empty">正在读取服务商教程…</p>`}</div>
    </section>
    <section class="models-section models-connected" aria-labelledby="models-connected-title">
      <div class="models-section__head"><h3 id="models-connected-title">已连接的来源</h3><p>点一下切换当前模型；输入框下方也可以按对话切换。</p></div>
      <div class="models-sources">${sourceRows || magpieSource ? `${sourceRows}${magpieSource}` : `<p class="models-empty">还没有已连接的来源。导入本机配置或粘贴 API Key 后会出现在这里。</p>`}</div>
    </section>
  </section>`;
  if (document.activeElement === document.body || document.activeElement === null) {
    const selector = previousFocusId.length > 0
      ? `#${CSS.escape(previousFocusId)}`
      : previousFocusAttr === undefined
        ? ""
        : `[${previousFocusAttr}${previousFocusValue.length > 0 ? `="${CSS.escape(previousFocusValue)}"` : ""}]`;
    const next = selector.length > 0 ? host.querySelector(selector) : null;
    if (next instanceof HTMLElement) next.focus();
  }
}

async function loadModelAccounts({ force = false } = {}) {
  if ((!force && state.modelAccountsLoaded) || state.modelAccountsLoading) return;
  state.modelAccountsLoading = true;
  state.signatures.modelsPage = "";
  renderModelsPage();
  try {
    const result = await api("/api/model-accounts");
    state.modelAccounts = Array.isArray(result.platforms) ? result.platforms : [];
    state.modelProviders = Array.isArray(result.providers) ? result.providers : [];
    state.modelAccountsLoaded = true;
  } catch {
    state.modelAccountsLoaded = true;
  } finally {
    state.modelAccountsLoading = false;
    state.signatures.modelsPage = "";
    renderModelsPage();
  }
}

async function loadModelProviders(options = {}) {
  await loadModelAccounts(options);
}

async function refreshModelProvidersAfterChange() {
  await refresh({ preserveScroll: true });
  await loadModelOptions({ force: true });
  await loadModelAccounts({ force: true });
}

async function importModelAccountFromUi(platformId, kind = "api") {
  if (state.modelAccountBusy) return;
  state.modelAccountBusy = platformId;
  state.modelAccountNotice = "";
  state.signatures.modelsPage = "";
  renderModelsPage();
  try {
    const result = await api("/api/model-accounts/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ platform: platformId, kind }),
    });
    if (result.config) state.config = { ...(state.config || {}), config: result.config };
    if (Array.isArray(result.platforms)) state.modelAccounts = result.platforms;
    const conversationId = activeConversationId();
    if (conversationId) {
      const choice = readTurnChoice(conversationId);
      writeTurnChoice(conversationId, { model: "", effort: choice.effort });
    }
    await refreshModelProvidersAfterChange();
    state.modelAccountNotice = `已导入 ${result.profile?.label || platformId}，当前模型：${result.profile?.model || result.config?.mainAgentModel || ""}`;
    announce(state.modelAccountNotice);
  } catch (error) {
    state.modelAccountNotice = error.message || "导入失败";
    announce(error.message || "导入失败", true);
  } finally {
    state.modelAccountBusy = "";
    state.signatures.modelsPage = "";
    renderModelsPage();
  }
}

async function importMagpieModels() {
  if (state.modelAccountBusy) return;
  state.modelAccountBusy = "magpie";
  state.modelAccountNotice = "";
  state.signatures.modelsPage = "";
  renderModelsPage();
  try {
    const baseUrl = $("magpie-api-url")?.value?.trim() || "";
    const apiKey = $("magpie-api-key")?.value?.trim() || "";
    const result = await api("/api/model-providers/import-magpie", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...(baseUrl ? { baseUrl } : {}), ...(apiKey ? { apiKey } : {}) }),
    });
    await refreshModelProvidersAfterChange();
    state.modelAccountNotice = `已导入 Magpie 的 ${result.imported || 0} 个模型，当前模型：${result.profile?.model || result.config?.mainAgentModel || ""}`;
    announce(state.modelAccountNotice);
  } catch (error) {
    state.modelAccountNotice = error.message || "导入失败";
    announce(error.message, true);
  } finally {
    state.modelAccountBusy = "";
    state.signatures.modelsPage = "";
    renderModelsPage();
  }
}

async function discoverProviderModels() {
  const preset = state.modelProviders.find((provider) => provider.id === state.providerForm.providerId);
  if (!preset) return;
  const baseUrl = $("provider-base-url")?.value?.trim() || preset.baseUrl || "";
  const apiKey = $("provider-api-key")?.value?.trim() || "";
  state.providerForm = { ...state.providerForm, baseUrl, apiKey, busy: true, error: "", success: "" };
  state.signatures.modelsPage = "";
  renderModelsPage();
  try {
    const result = await api("/api/model-providers/discover", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ providerId: preset.id, baseUrl, apiKey }),
    });
    const models = Array.isArray(result.models) ? result.models : [];
    state.providerForm = {
      ...state.providerForm,
      busy: false,
      baseUrl: result.provider?.baseUrl || baseUrl,
      models,
      success: `找到 ${models.length} 个模型，确认后点“连接并设为当前模型”。`,
    };
  } catch (error) {
    state.providerForm = { ...state.providerForm, busy: false, error: error.message || "获取模型失败" };
  }
  state.signatures.modelsPage = "";
  renderModelsPage();
}

async function connectProviderFromForm() {
  const preset = state.modelProviders.find((provider) => provider.id === state.providerForm.providerId);
  if (!preset) return;
  const baseUrl = $("provider-base-url")?.value?.trim() || preset.baseUrl || "";
  const apiKey = $("provider-api-key")?.value?.trim() || "";
  const manualModel = $("provider-model")?.value?.trim() || $("provider-model-select")?.value?.trim() || "";
  if (!baseUrl) {
    state.providerForm = { ...state.providerForm, baseUrl, apiKey, error: "请先填写 API 地址。", success: "" };
    state.signatures.modelsPage = "";
    renderModelsPage();
    return;
  }
  if (!apiKey && preset.id !== "custom") {
    state.providerForm = { ...state.providerForm, baseUrl, apiKey, error: "请先粘贴这家服务商的 API Key。", success: "" };
    state.signatures.modelsPage = "";
    renderModelsPage();
    return;
  }
  state.providerForm = { ...state.providerForm, baseUrl, apiKey, busy: true, error: "", success: "" };
  state.signatures.modelsPage = "";
  renderModelsPage();
  try {
    let models = Array.isArray(state.providerForm.models) ? [...state.providerForm.models] : [];
    let resolvedBaseUrl = baseUrl;
    if (models.length === 0) {
      const found = await api("/api/model-providers/discover", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ providerId: preset.id, baseUrl, apiKey }),
      });
      models = Array.isArray(found.models) ? found.models : [];
      resolvedBaseUrl = found.provider?.baseUrl || baseUrl;
    }
    const chosen = manualModel || models[0]?.id || "";
    if (!chosen) throw new Error("没有获取到可用模型，请手动填写模型名后再连接。");
    const result = await api("/api/model-providers/connect", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        providerId: preset.id,
        label: preset.name,
        baseUrl: resolvedBaseUrl,
        apiKey,
        model: chosen,
        models: [...new Set([chosen, ...models.map((model) => model.id)])],
      }),
    });
    state.providerForm = { ...state.providerForm, busy: false, apiKey: "", baseUrl: resolvedBaseUrl, model: chosen, models: [], error: "", success: `已连接 ${preset.name} · ${chosen}` };
    const conversationId = activeConversationId();
    if (conversationId) {
      const choice = readTurnChoice(conversationId);
      writeTurnChoice(conversationId, { model: "", effort: choice.effort });
    }
    await refreshModelProvidersAfterChange();
    announce(`已连接 ${preset.name}，当前模型：${chosen}`);
  } catch (error) {
    state.providerForm = { ...state.providerForm, busy: false, error: error.message || "连接失败" };
    state.signatures.modelsPage = "";
    renderModelsPage();
    announce(error.message || "连接失败", true);
  }
}

async function switchToModel(reference) {
  if (!reference) return;
  try {
    if (reference.startsWith("profile::")) {
      const [, profileId, ...rest] = reference.split("::");
      const model = rest.join("::");
      await api("/api/model-providers/select", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ profileId, model }),
      });
    } else {
      await api("/api/gateways/magpie/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: reference }),
      });
    }
    state.modelMagpiePick = "";
    const conversationId = activeConversationId();
    if (conversationId) {
      const choice = readTurnChoice(conversationId);
      writeTurnChoice(conversationId, { model: "", effort: choice.effort });
    }
    await refreshModelProvidersAfterChange();
    announce("模型已切换。");
  } catch (error) {
    announce(error.message, true);
  }
}

let agentPageFocusId = "";
let agentPageFocusSelector = "";

function agentFocusSelectorOf(element) {
  if (!(element instanceof HTMLElement)) return "";
  if (element.id.length > 0) return `#${CSS.escape(element.id)}`;
  const attribute = ["data-gateway-apply", "data-gateway-refresh", "data-gateway-clear", "data-settings-refresh"]
    .find((name) => element.hasAttribute(name));
  if (attribute === undefined) return "";
  const value = element.getAttribute(attribute) || "";
  return value.length > 0 ? `[${attribute}="${CSS.escape(value)}"]` : `[${attribute}]`;
}

function renderAgentPage() {
  const host = $("agent-page");
  if (!host || !state.settings) return;
  const settings = state.settings;
  const gateway = state.gateways.find((candidate) => candidate.id === "magpie");
  const mainAgentModel = state.config?.config?.mainAgentModel || "";
  const contextWindowConfig = state.config?.config?.contextWindow || "";
  const modelContextWindows = state.config?.config?.modelContextWindows || {};
  const signature = JSON.stringify([
    settings.agents,
    gateway,
    mainAgentModel,
    state.gatewayLoading,
    contextWindowConfig,
    modelContextWindows,
  ]);
  if (state.signatures.agentPage === signature) return;
  state.signatures.agentPage = signature;
  // A background gateway poll can change this card while the owner is tabbing
  // through it; remember the focused control so replacing the panel does not
  // drop keyboard focus onto the page body.
  // 后台网关轮询可能在所有者 Tab 浏览时改变这张卡片；记住聚焦控件，避免替换面板
  // 时把键盘焦点丢到页面 body 上。
  const previousFocus = document.activeElement instanceof HTMLElement && host.contains(document.activeElement) ? document.activeElement : null;
  const previousFocusId = previousFocus?.id ?? "";
  const focusLost = document.activeElement === null || document.activeElement === document.body;
  const previousFocusAttribute = previousFocus === null
    ? undefined
    : ["data-gateway-apply", "data-gateway-refresh", "data-gateway-clear", "data-settings-refresh"].find((name) => previousFocus.hasAttribute(name));
  const gatewayState = gateway?.running
    ? { label: t("gateway-running"), tone: "success" }
    : gateway?.installed
      ? { label: t("gateway-stopped"), tone: "warning" }
      : { label: t("gateway-not-found"), tone: "neutral" };
  const gatewayBadge = ui.badge(
    state.gatewayLoading && gateway === undefined ? t("gateway-checking") : gatewayState.label,
    state.gatewayLoading && gateway === undefined ? "neutral" : gatewayState.tone,
    { dot: true },
  );
  const exposedModels = (gateway?.models || []).filter((model) => model.compatible !== false);
  const selectedModel = selectedGatewayModel(mainAgentModel, exposedModels);
  const modelSelect = exposedModels.length
    ? ui.select({
        value: selectedModel,
        attributes: { id: "gateway-model", "aria-label": t("gateway-model") },
        options: exposedModels.map((model) => ({
          value: model.id,
          label: `${model.name}${model.provider && model.provider !== String(model.id).split("/")[0] ? ` · ${model.provider}` : ""}`,
        })),
      })
    : "";
  const gatewayControls = gateway?.running && exposedModels.length
    ? `<div class="gateway-controls">
        <div class="gateway-controls__row">${modelSelect}${ui.button({ label: t("gateway-use"), iconName: "arrow", variant: "primary", disabled: !selectedModel, attributes: { "data-gateway-apply": "" } })}</div>
        ${contextWindowBadgeMarkup(mainAgentModel || selectedModel)}
        <div class="c-cluster gateway-controls__actions">${ui.button({ label: t("gateway-refresh"), iconName: "refresh", variant: "secondary", attributes: { "data-gateway-refresh": "" } })}${mainAgentModel ? ui.button({ label: t("gateway-clear"), variant: "ghost", attributes: { "data-gateway-clear": "" } }) : ""}</div>
      </div>`
    : `<div class="gateway-controls"><div class="c-cluster">${ui.button({ label: t("gateway-refresh"), iconName: "refresh", variant: "secondary", attributes: { "data-gateway-refresh": "" } })}</div><span class="gateway-hint">${escape(gateway?.running && gateway.modelCount > 0 ? t("gateway-pi-hint") : gateway?.error || t("gateway-start-hint"))}</span></div>`;
  const gatewayCard = ui.card({
    title: "Magpie Gateway",
    subtitle: "Clone AI 的模型端点，由本机 Magpie Gateway 提供。",
    tone: gateway?.running ? "accent" : "warning",
    className: "agent-gateway",
    actions: gatewayBadge,
    body: `<div class="gateway-layout"><div class="gateway-summary">${ui.providerMark("Magpie", "magpie")}<div class="gateway-summary__copy"><strong>${escape(gateway?.running ? t("gateway-connected") : gateway?.installed ? t("gateway-installed") : t("gateway-unavailable"))}</strong><p class="agent-role-note">${escape(t("gateway-recognition-note"))}</p></div></div>${gatewayControls}</div>`,
  });
  const agentRows = settings.agents.map((agent) => {
    const description = agent.role === "external" ? t("external-unavailable") : agent.description;
    const purpose = agent.role === "external" ? t("external-unavailable-detail") : agent.purpose;
    return ui.listRow({
      leading: ui.providerMark("Built-in", "native"),
      title: agent.title,
      description,
      meta: `${ui.badge(agentRoleLabel(agent.role), "neutral")}<span>${escape(purpose)}</span>`,
    });
  }).join("");
  const allEnabled = settings.agents.length > 0 && settings.agents.every((agent) => agent.enabled);
  host.innerHTML = `<div class="agent-page">
    ${ui.sectionHeader({
      eyebrow: "运行时",
      title: "Agent 与网关",
      description: "云舟、Magpie 与 Worker 的连接。",
    })}
    <div class="c-stat-grid agent-overview">${ui.stat({ label: "云舟", value: "内置", detail: "Clone AI 原生工具循环", tone: "success" })}${ui.stat({ label: t("stat-gateway"), value: gateway?.running ? t("online") : t("offline"), detail: gateway?.modelCount ? `${exposedModels.length} ${t("gateway-models-usable")}` : "等待模型端点", tone: gateway?.running && exposedModels.length ? "success" : "warning" })}</div>
    ${gatewayCard}
    <div class="agent-section-head"><div><h3>${t("roles-bindings")}</h3><p>${t("roles-section-lead")}</p></div><div class="agent-section-status">${ui.badge(t(allEnabled ? "workers-enabled" : "workers-some-disabled"), allEnabled ? "success" : "neutral", { dot: true })}</div></div>
    <div id="agent-settings-list" class="c-list agent-role-list">${agentRows}</div>
    <p class="agent-role-note">${escape(t("workers-external-note"))}</p>
    <p class="agent-role-note">${escape(t("agents-note"))}</p>
  </div>`;
  if (previousFocus !== null || (focusLost && agentPageFocusSelector.length > 0)) {
    const selector = previousFocusId.length > 0
      ? `#${CSS.escape(previousFocusId)}`
      : previousFocusAttribute === undefined
        ? agentPageFocusSelector
        : `[${previousFocusAttribute}]`;
    const next = selector.length > 0 ? host.querySelector(selector) : null;
    if (next instanceof HTMLElement && (document.activeElement === document.body || document.activeElement === null)) next.focus();
  }
}
function selectedGatewayModel(current, models) {
  return models.some((model) => model.id === current) ? current : models[0]?.id || "";
}
async function refreshGateways({ announceFailure = false } = {}) {
  state.gatewayLoading = true;
  state.signatures.agentPage = "";
  renderAgentPage();
  try {
    const result = await api("/api/gateways");
    renderGateways(result.gateways || []);
  } catch (error) {
    if (announceFailure) announce(error.message, true);
  } finally {
    state.gatewayLoading = false;
    state.signatures.agentPage = "";
    renderAgentPage();
  }
}
async function useGatewayModel() {
  const model = $("gateway-model")?.value;
  if (!model) {
    announce(t("gateway-model-required"), true);
    return;
  }
  const button = document.querySelector("[data-gateway-apply]");
  if (button) button.disabled = true;
  try {
    const result = await api("/api/gateways/magpie/apply", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model }),
    });
    if (state.config?.config) {
      state.config.config.mainAgentBaseUrl = result.config?.mainAgentBaseUrl;
      state.config.config.mainAgentModel = result.config?.mainAgentModel;
    }
    await refresh({ preserveScroll: true });
    await refreshGateways();
    announce(t("gateway-model-applied"));
  } catch (error) {
    if (button) button.disabled = false;
    announce(error.message, true);
  }
}
async function clearGatewayModel() {
  try {
    await api("/api/gateways/magpie/apply", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "" }),
    });
    await refresh({ preserveScroll: true });
    await refreshGateways();
    announce(t("gateway-model-cleared"));
  } catch (error) {
    announce(error.message, true);
  }
}
function renderSituation(situation, config) {
  state.situation = situation;
  state.config = config;
  syncSimpleExperienceFromConfig(config?.config);
  const signature = JSON.stringify([situation, config]);
  if (state.signatures.situation === signature) {
    renderAgentPage();
    renderContextWindowSettings();
    renderModelsPage();
    return;
  }
  state.signatures.situation = signature;
  const overdue = situation.overdue || [];
  const dueSoon = situation.dueSoon || [];
  const goals = situation.activeGoals || [];
  const boundaries = situation.selfModel || [];
  const rows = [];
  if (overdue.length) rows.push(`<div class="settings-card"><h4>已逾期 (${overdue.length})</h4>${overdue.slice(0, 6).map((item) => `<p>${escape(item.title)} · 应于 ${escape(String(item.dueAt || "").slice(0, 10))}</p>`).join("")}</div>`);
  if (dueSoon.length) rows.push(`<div class="settings-card"><h4>即将到期 (${dueSoon.length})</h4>${dueSoon.slice(0, 6).map((item) => `<p>${escape(item.title)} · ${escape(String(item.dueAt || "").slice(0, 10))}</p>`).join("")}</div>`);
  if (goals.length) rows.push(`<div class="settings-card"><h4>进行中的目标 (${goals.length})</h4>${goals.slice(0, 6).map((item) => `<p>${escape(item.title)}</p>`).join("")}</div>`);
  if (boundaries.length) rows.push(`<div class="settings-card"><h4>你声明过的边界 (${boundaries.length})</h4>${boundaries.slice(0, 6).map((item) => `<p>${escape(item.statement)}</p>`).join("")}</div>`);
  // Folders are long-term memory, not configuration: they are learned from the
  // owner's own requests, so this card is a record of use rather than a setting.
  // 文件夹是长期记忆而不是配置：它们从所有者自己的请求中学到，因此这张卡片是使用记录，不是设置。
  const folders = situation.folders || [];
  if (folders.length) {
    const stamp = (value) => {
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString("zh-CN", { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
    };
    rows.push(`<div class="settings-card"><h4>分身记住的文件夹 (${folders.length})</h4><ul class="settings-data-list">${folders.map((folder) => `<li><code>${escape(folder.path)}</code><span class="settings-data-meta">${Number(folder.uses) || 0} 次请求 · 最近 ${escape(stamp(folder.lastUsedAt))}</span></li>`).join("")}</ul><p class="agent-runtime-note">从你过去的请求中学到的长期记忆，不是设置；云舟在你需要时会主动读取，不随每回合注入。</p></div>`);
  }
  $("situation-overview").innerHTML = rows.length
    ? rows.join("")
    : `<div class="memory-empty">还没有记录任何目标、承诺或观察。分身只会依据你确认过的内容行动。</div>`;
  const paths = config.paths || {};
  $("config-paths").innerHTML = `<h4>本地数据</h4><dl class="settings-data-pairs"><div><dt>数据目录</dt><dd><code>${escape(paths.dataDirectory || "-")}</code></dd></div><div><dt>Provider 配置</dt><dd><code>${escape(paths.providersFile || "-")}</code></dd></div><div><dt>记忆</dt><dd><code>${escape(paths.memoryDirectory || "-")}</code></dd></div></dl><span class="settings-value">仅本机</span>`;
  renderComposerChoice();
  renderAgentPage();
  renderContextWindowSettings();
  renderModelsPage();
}

/** Render the owner-facing phone binding state; secrets are deliberately never rendered. 渲染面向所有者的手机绑定状态；这里刻意不渲染任何秘密值。 */
function renderWhatsApp(status) {
  if (!status) return;
  state.whatsapp = status;
  // The three-second refresh returns the same status almost every time.
  // Rewriting these innerHTML panels under a click invalidates layout and
  // loses any hover or focus inside them for no change.
  // 3 秒刷新几乎每次都返回同一份状态。无变化时重写这些 innerHTML 面板会在点击之下
  // 触发布局失效，并丢掉悬停/焦点，因此状态未变时直接返回。
  const signature = JSON.stringify(status);
  if (state.signatures.whatsapp === signature) return;
  state.signatures.whatsapp = signature;
  const configured = status.configured === true;
  const bridgeRunning = status.bridge?.running === true;
  const tunnelRunning = status.tunnel?.running === true;
  const managedTunnel = status.tunnel?.managed === true;
  const tunnelUrl = status.tunnel?.webhookUrl || "";
  const verified = Boolean(status.bridge?.webhookVerifiedAt);
  const phone = status.phoneNumberId ? `Phone Number ID ${status.phoneNumberId}` : "还没有保存 Phone Number ID";
  if ($("mobile-state")) $("mobile-state").textContent = status.ready ? "已连接" : configured ? (bridgeRunning ? "待验证" : "已停止") : "未绑定";
  if ($("whatsapp-credential-state")) $("whatsapp-credential-state").textContent = configured ? "已保存" : "未配置";
  if ($("whatsapp-tunnel-state")) $("whatsapp-tunnel-state").textContent = managedTunnel ? "服务器入口" : tunnelRunning ? "运行中" : "未启动";
  if ($("whatsapp-ready-state")) $("whatsapp-ready-state").textContent = status.ready ? "已接通" : "等待配置";
  const allowed = Array.isArray(status.allowedNumbers) ? status.allowedNumbers : [];
  if (!state.whatsappDirty && $("whatsapp-allowed-numbers") && document.activeElement !== $("whatsapp-allowed-numbers")) {
    $("whatsapp-allowed-numbers").value = allowed.join(", ");
  }
  if (!state.whatsappDirty && $("whatsapp-phone-number-id") && document.activeElement !== $("whatsapp-phone-number-id")) {
    $("whatsapp-phone-number-id").value = status.phoneNumberId || "";
  }
  if (!state.whatsappDirty && $("whatsapp-verify-token") && document.activeElement !== $("whatsapp-verify-token")) {
    $("whatsapp-verify-token").value = status.verifyToken || "";
  }
  if ($("whatsapp-webhook-url")) $("whatsapp-webhook-url").textContent = tunnelUrl || "还没有公网地址";
  const install = $("whatsapp-install-cloudflared");
  if (install) install.hidden = managedTunnel || status.tunnel?.cloudflaredInstalled === true;
  if ($("whatsapp-start-tunnel")) $("whatsapp-start-tunnel").hidden = managedTunnel;
  if ($("whatsapp-stop-tunnel")) $("whatsapp-stop-tunnel").hidden = managedTunnel;
  if ($("whatsapp-start-tunnel")) $("whatsapp-start-tunnel").disabled = !configured || status.tunnel?.cloudflaredInstalled !== true || tunnelRunning;
  if ($("whatsapp-stop-tunnel")) $("whatsapp-stop-tunnel").disabled = !tunnelRunning;
  if ($("whatsapp-copy-webhook")) $("whatsapp-copy-webhook").disabled = !tunnelUrl;
  if ($("whatsapp-verify")) $("whatsapp-verify").disabled = !configured;
  if ($("whatsapp-stop-bridge")) $("whatsapp-stop-bridge").disabled = !bridgeRunning;
  if ($("whatsapp-tunnel-hint")) {
    $("whatsapp-tunnel-hint").textContent = status.tunnel?.error
      || (status.bridge?.stale
        ? "检测到旧版本手机桥仍在运行；点击“保存并启动手机桥”会安全地替换它。"
        : managedTunnel ? "服务器已经提供固定 HTTPS 入口；不需要在本机安装隧道工具。" : tunnelRunning ? "复制这个 HTTPS 地址 + /webhook 到 Meta；隧道地址通常会在重启后变化。" : status.tunnel?.cloudflaredInstalled ? "点击启动免费隧道，生成 Meta 可访问的地址。" : "还没有 cloudflared；可以在这里一键安装。");
  }
  if ($("whatsapp-verify-result")) $("whatsapp-verify-result").textContent = configured ? phone : "先填写四项凭据和一个手机号。";
  const overview = $("whatsapp-overview");
  if (overview) {
    overview.innerHTML = `<div class="mobile-status-card ${configured ? "is-ready" : ""}"><b>${configured ? "本机已保存绑定" : "还没有绑定手机"}</b><span>${escape(phone)}</span><span>${bridgeRunning ? "手机桥在线" : "手机桥未启动"} · ${tunnelRunning ? "公网入口在线" : "公网入口未启动"}</span>${status.bridge?.error ? `<span class="mobile-status-error">${escape(status.bridge.error)}</span>` : ""}</div>`;
  }
  const checklist = $("whatsapp-checklist");
  if (checklist) {
    const rows = [
      [configured, "填写 Cloud API 凭据和白名单号码"],
      [bridgeRunning, "手机桥在本机运行"],
      [tunnelRunning, "HTTPS Webhook 地址已生成"],
      [verified, "Meta 已成功验证 Webhook"],
      [Boolean(status.bridge?.lastMessageAt), status.bridge?.lastMessageAt ? `收到手机消息（${time(status.bridge.lastMessageAt)}）` : "从手机发一条 WhatsApp 做最终测试"],
    ];
    checklist.innerHTML = rows.map(([done, text]) => `<li class="${done ? "is-done" : ""}"><span>${done ? "✓" : "○"}</span>${escape(String(text))}</li>`).join("");
  }
  syncWhatsAppSaveState();
}

function syncWhatsAppSaveState() {
  const button = $("whatsapp-save");
  if (!button) return;
  const value = (id) => $("whatsapp-" + id)?.value?.trim() ?? "";
  const configured = state.whatsapp?.configured === true;
  const identityReady = Boolean(value("allowed-numbers") && value("phone-number-id") && value("verify-token"));
  const secretsReady = configured || Boolean(value("access-token") && value("app-secret"));
  const ready = identityReady && secretsReady;
  button.disabled = !ready;
  button.title = ready
    ? ""
    : configured
      ? "请填写允许的手机号、Phone Number ID 和 Verify Token。"
      : "请填写允许的手机号、Phone Number ID、Access Token、App Secret 和 Verify Token。";
}

async function refreshWhatsApp() {
  if (state.whatsappLoading) return;
  state.whatsappLoading = true;
  try {
    const result = await api("/api/mobile/whatsapp");
    renderWhatsApp(result.status);
  } catch (error) {
    announce(error.message, true);
  } finally {
    state.whatsappLoading = false;
  }
}

async function saveWhatsAppBinding() {
  const button = $("whatsapp-save");
  if (button) button.disabled = true;
  try {
    const result = await api("/api/mobile/whatsapp/binding", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        allowedNumbers: $("whatsapp-allowed-numbers").value,
        phoneNumberId: $("whatsapp-phone-number-id").value,
        accessToken: $("whatsapp-access-token").value,
        appSecret: $("whatsapp-app-secret").value,
        verifyToken: $("whatsapp-verify-token").value,
      }),
    });
    $("whatsapp-access-token").value = "";
    $("whatsapp-app-secret").value = "";
    state.whatsappDirty = false;
    renderWhatsApp(result.status);
    announce("手机绑定已保存，手机桥已启动。");
  } catch (error) {
    announce(error.message, true);
  } finally {
    syncWhatsAppSaveState();
  }
}

async function verifyWhatsAppBinding() {
  const button = $("whatsapp-verify");
  if (button) button.disabled = true;
  try {
    const result = await api("/api/mobile/whatsapp/verify", { method: "POST" });
    renderWhatsApp(result.status);
    const name = result.profile?.verifiedName || "Meta 号码";
    const phone = result.profile?.displayPhoneNumber || "";
    $("whatsapp-verify-result").textContent = `${name}${phone ? ` · ${phone}` : ""} 已验证`;
    announce("Meta 凭据验证通过。");
  } catch (error) {
    if ($("whatsapp-verify-result")) $("whatsapp-verify-result").textContent = error.message;
    announce(error.message, true);
  } finally {
    if (button) button.disabled = false;
  }
}

async function startWhatsAppTunnel() {
  const button = $("whatsapp-start-tunnel");
  if (button) { button.disabled = true; button.textContent = "正在启动…"; }
  try {
    const result = await api("/api/mobile/whatsapp/tunnel/start", { method: "POST" });
    renderWhatsApp(result.status);
    announce("公网 Webhook 地址已生成。");
  } catch (error) {
    announce(error.message, true);
    await refreshWhatsApp();
  } finally {
    if (button) { button.disabled = false; button.textContent = "启动免费隧道"; }
  }
}

async function installCloudflared() {
  if (!(await confirmDialog("这会用 Homebrew 安装 cloudflared。安装不会触碰 WhatsApp 凭据。继续吗？", "安装"))) return;
  const button = $("whatsapp-install-cloudflared");
  if (!beginBusy(button)) {
    announce("正在安装 cloudflared，请稍候。", true);
    return;
  }
  if (button) button.textContent = "正在安装…";
  try {
    const result = await api("/api/mobile/whatsapp/tunnel/install", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ acknowledgeInstall: true }),
    });
    renderWhatsApp(result.status);
    announce(result.installed ? "cloudflared 已安装。" : "安装命令结束，但仍未找到 cloudflared；请查看安装输出。");
  } catch (error) {
    announce(error.message, true);
  } finally {
    endBusy(button);
    if (button) button.textContent = "安装 cloudflared";
  }
}

async function stopWhatsAppTunnel() {
  try {
    const result = await api("/api/mobile/whatsapp/tunnel/stop", { method: "POST" });
    renderWhatsApp(result.status);
    announce("公网隧道已停止。");
  } catch (error) {
    announce(error.message, true);
  }
}

async function stopWhatsAppBridge() {
  const button = $("whatsapp-stop-bridge");
  if (button) button.disabled = true;
  try {
    const result = await api("/api/mobile/whatsapp/bridge/stop", { method: "POST" });
    renderWhatsApp(result.status);
    announce("手机桥已停止；保存的凭据仍然保留。");
  } catch (error) {
    announce(error.message, true);
  } finally {
    if (button) button.disabled = false;
  }
}

function generateWhatsAppVerifyToken() {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  const token = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
  const input = $("whatsapp-verify-token");
  if (input) {
    input.value = token;
    state.whatsappDirty = true;
    syncWhatsAppSaveState();
    input.focus();
    input.select();
  }
}

async function copyText(value, successMessage) {
  if (!value) {
    announce("还没有可复制的内容。", true);
    return;
  }
  try {
    await navigator.clipboard.writeText(value);
    announce(successMessage);
  } catch {
    announce("复制失败，请重试。", true);
  }
}

async function copyMessageText(value, button) {
  const text = String(value ?? "");
  if (!text.trim()) {
    announce("还没有可复制的内容。", true);
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    if (button instanceof HTMLElement) {
      const original = button.textContent;
      button.dataset.copying = "true";
      button.textContent = "已复制";
      window.setTimeout(() => {
        if (!button.isConnected) return;
        delete button.dataset.copying;
        button.textContent = original;
      }, 1200);
    }
    announce("已复制。");
  } catch {
    announce("复制失败，请重试。", true);
  }
}

function openMobileBinding() {
  // The phone connection entry has been removed from the product UI; keep this as a no-op for stale callers.
  // 连接手机入口已从产品界面移除；保留空实现，避免旧调用导致崩溃。
  return;
}

function openMetaDeveloperConsole() {
  if (window.CloneNative?.openURL) {
    window.CloneNative.openURL("https://developers.facebook.com/apps/");
    return;
  }
  announce("当前窗口无法打开外部链接，请手动访问 developers.facebook.com/apps。", true);
}

function openExternalUrl(url) {
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return;
  if (window.CloneNative?.openURL) {
    window.CloneNative.openURL(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

async function loadModelOptions({ force = false } = {}) {
  if ((!force && state.modelOptionsLoaded) || state.modelOptionsLoading) return;
  state.modelOptionsLoading = true;
  try {
    const result = await api("/api/options");
    state.modelOptions = Array.isArray(result.models) ? result.models : [];
    state.modelOptionDefaults = {
      model: typeof result.mainAgentModel === "string" ? result.mainAgentModel : "",
      effort: typeof result.mainAgentEffort === "string" ? result.mainAgentEffort : "",
    };
    state.modelOptionsLoaded = true;
    renderComposerChoice();
  } catch {
    // A catalog failure must not hide the rest of the composer.
    // 目录读取失败不应遮住输入框的其余部分。
    state.modelOptionsLoaded = true;
  } finally {
    state.modelOptionsLoading = false;
  }
}

function chooseNativeDirectory(purpose, onChoose) {
  if (window.CloneNative?.chooseDirectory) {
    window.CloneNative.onDirectoryChosen = (selectedPurpose, path) => {
      window.CloneNative.onDirectoryChosen = undefined;
      window.CloneNative.onDirectoryCancelled = undefined;
      if (selectedPurpose === purpose) void onChoose(path);
    };
    window.CloneNative.onDirectoryCancelled = () => {
      window.CloneNative.onDirectoryChosen = undefined;
      window.CloneNative.onDirectoryCancelled = undefined;
    };
    window.CloneNative.chooseDirectory(purpose);
    return;
  }
  announce(t("directory-native-only"), true);
}

/* ---------- Authority and owner-data export ---------- */
const AUTHORITY_DEFAULT_LEVEL = "act_auto";
const AUTHORITY_DOMAINS = [
  ["files", "文件", "读取或写入文件与目录"],
  ["shell", "Shell 命令", "在本机执行命令前缀，例如 git"],
  ["network", "网络", "访问主机名或 *"],
];
const AUTHORITY_LEVELS = [
  ["act_auto", "Auto"],
  ["allow_all", "完全允许"],
];
// Old configs and the corrupt-file fail-closed value may still hold these; the
// owner sees them only when one is selected, and can replace it with a visible level.
// 旧配置与损坏文件的 fail-closed 值仍可能保存它们；只有当前值是其一时才显示，所有者可换成
// 可见档位。
const AUTHORITY_LEGACY_LEVELS = [
  ["observe", "旧配置：只读"],
  ["prepare", "旧配置：可准备"],
  ["act_with_approval", "旧配置：逐次批准"],
];
const AUTHORITY_ACCESS = [["read", "读取"], ["write", "写入"], ["exec", "执行"]];

function authorityLevelLabel(level) {
  return [...AUTHORITY_LEVELS, ...AUTHORITY_LEGACY_LEVELS].find(([value]) => value === level)?.[1] || level;
}

function authorityLevelOptions(selected) {
  const legacy = AUTHORITY_LEGACY_LEVELS.find(([value]) => value === selected);
  const options = legacy === undefined ? AUTHORITY_LEVELS : [...AUTHORITY_LEVELS, legacy];
  return options.map(([value, label]) => `<option value="${value}"${value === selected ? " selected" : ""}>${label}</option>`).join("");
}

function renderAuthority() {
  const host = $("authority-root");
  if (!host || !state.authority) return;
  const domains = state.authority.domains || {};
  const policies = (state.authority.policies || []).filter((policy) => policy.revokedAt === undefined);
  const domainLevels = AUTHORITY_DOMAINS.map(([domain]) => domains[domain] || AUTHORITY_DEFAULT_LEVEL);
  const allowAllCount = domainLevels.filter((level) => level === "allow_all").length;
  const summaryTitle = allowAllCount === 0
    ? "所有域均为 Auto"
    : allowAllCount === domainLevels.length
      ? `${allowAllCount} 个域均为完全允许`
      : `${allowAllCount} 个域为完全允许`;
  const summaryDetail = allowAllCount === 0
    ? "高危先确认 · 受保护位置拒绝"
    : allowAllCount === domainLevels.length
      ? "外部与不可逆动作不再确认 · 受保护位置仍拒绝"
      : "其余域仍按各自档位执行";
  const domainRows = AUTHORITY_DOMAINS.map(([domain, title, detail]) => {
    const level = domains[domain] || AUTHORITY_DEFAULT_LEVEL;
    return `<article class="agent-setting"><div><h3>${title}</h3><p>${detail}</p></div><select${level === "allow_all" ? ' class="is-allow-all"' : ""} data-authority-domain="${domain}" aria-label="${title}的自主档位">${authorityLevelOptions(level)}</select></article>`;
  }).join("");
  const policyRows = policies.length
    ? policies.map((policy) => `<article class="memory-card"><div class="memory-meta"><span>${escape(policy.label)}</span><span>最高 ${escape(authorityLevelLabel(policy.maxAutonomy))}</span></div><p class="context-summary">${policy.scopes.map((scope) => `${escape(scope.domain)}:${escape(scope.access)}:${escape(scope.resource)}`).join(" · ")}</p><small>${policy.validUntil ? `有效至 ${escape(policy.validUntil)}` : "长期有效"} · ${escape(policy.id)}</small><div class="memory-tool-row"><button class="secondary" type="button" data-authority-revoke="${escape(policy.id)}">撤销</button></div></article>`).join("")
    : `<div class="memory-empty">没有常设策略。自动执行不需要策略；常设策略只用于进一步收紧某个 Scope。</div>`;
  host.innerHTML = `<div class="authority-summary${allowAllCount > 0 ? " is-warn" : ""}"><b>${escape(summaryTitle)}</b><span>${escape(summaryDetail)}</span></div><div class="authority-grid">${domainRows}</div>
    <details class="authority-advanced">
      <summary>高级：常设策略（可选）</summary>
      <p class="agent-runtime-note">不配置也能正常使用。策略在它覆盖的 Scope 内生效；同一 Scope 被多条策略覆盖时，最低的上限生效。</p>      <div class="memory-list">${policyRows}</div>
      <form id="authority-policy-form" class="authority-form">
        <h4>新增常设策略</h4>
        <div class="memory-tool-row"><input id="authority-policy-label" type="text" placeholder="用途说明，例如：只允许整理下载目录" aria-label="策略用途"/></div>
        <div class="memory-tool-row">
          <select id="authority-policy-domain" aria-label="域">${AUTHORITY_DOMAINS.map(([value, label]) => `<option value="${value}">${label}</option>`).join("")}</select>
          <select id="authority-policy-access" aria-label="访问方式">${AUTHORITY_ACCESS.map(([value, label]) => `<option value="${value}">${label}</option>`).join("")}</select>
          <input id="authority-policy-resource" type="text" placeholder="资源：绝对路径 / 命令前缀 / 主机名" aria-label="资源"/>
        </div>
        <div class="memory-tool-row">
          <select id="authority-policy-max" aria-label="最高档位">${authorityLevelOptions("act_auto")}</select>
          <input id="authority-policy-until" type="date" aria-label="有效期至（可选）"/>
          <button class="primary" type="submit">添加策略</button>
        </div>
      </form>
    </details>`;
}

async function refreshAuthority() {
  if (state.authorityLoading) return;
  state.authorityLoading = true;
  try {
    const config = await api("/api/authority");
    state.authority = config.config;
    renderAuthority();
  } catch (error) {
    const host = $("authority-root");
    if (host) host.innerHTML = `<p class="memory-empty">读取权限失败：${escape(error.message)}</p>`;
  } finally {
    state.authorityLoading = false;
  }
}

async function setAuthorityDomain(domain, level) {
  try {
    const result = await api("/api/authority/domains", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ domain, level }) });
    state.authority = result.config;
    renderAuthority();
    announce(`${domain} 的自主档位已更新。`);
    void refreshAuthority();
  } catch (error) { announce(error.message, true); }
}

async function revokeAuthorityPolicy(id) {
if (!(await confirmDialog("撤销这条常设策略？撤销后，它覆盖的动作回到当前域档位。", "撤销"))) return;
  try {
    await api(`/api/authority/policies/${encodeURIComponent(id)}`, { method: "DELETE" });
    announce("策略已撤销。");
    await refreshAuthority();
  } catch (error) { announce(error.message, true); }
}

async function addAuthorityPolicy(form) {
  const label = $("authority-policy-label").value.trim();
  const domain = $("authority-policy-domain").value;
  const access = $("authority-policy-access").value;
  const resource = $("authority-policy-resource").value.trim();
  const maxAutonomy = $("authority-policy-max").value;
  const until = $("authority-policy-until").value;
  if (resource.length === 0) { announce("请填写策略覆盖的资源。", true); return; }
  const body = {
    label: label || `${domain} ${access} ${resource}`,
    scopes: [{ domain, access, resource }],
    maxAutonomy,
    ...(until ? { validUntil: new Date(`${until}T23:59:59`).toISOString() } : {}),
  };
  try {
    await api("/api/authority/policies", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    form.reset();
    announce("策略已添加。");
    await refreshAuthority();
  } catch (error) { announce(error.message, true); }
}

async function exportOwnerDataFromDesktop() {
  chooseNativeDirectory("export", async (destination) => {
    const button = $("data-export-choose");
    if (button) button.disabled = true;
    $("data-export-status").textContent = "正在导出…";
    try {
      const result = await api("/api/export", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ destination }) });
      state.exportDestination = result.destination;
      $("data-export-path").textContent = result.destination;
      $("data-export-reveal").hidden = false;
      $("data-export-status").textContent = `${result.summary}${result.excludes?.length ? ` 跳过：${result.excludes.join("；")}` : ""}`;
      announce("数据已导出。");
    } catch (error) {
      $("data-export-status").textContent = "";
      announce(error.message, true);
    } finally {
      if (button) button.disabled = false;
    }
  });
}

function revealExport() {
  if (!state.exportDestination) return;
  if (window.CloneNative?.revealInFinder) {
    window.CloneNative.revealInFinder(state.exportDestination);
    return;
  }
  announce(t("directory-native-only"), true);
}

/**
 * Saves one rendered table as CSV, the file Excel opens directly. The desktop
 * keeps the write on the daemon, after the owner picks a folder; a browser
 * preview has no native picker, so it falls back to a download.
 * 把一张已渲染的表格保存为 Excel 可直接打开的 CSV。桌面端在所有者在原生选择器里挑中
 * 文件夹后，由 daemon 完成写入；浏览器预览没有原生选择器，回退为下载。
 */
function exportMarkdownTable(csv) {
  if (!csv.trim()) { announce("这张表没有可导出的内容。", true); return; }
  const payload = String.fromCharCode(0xFEFF) + csv;
  if (!window.CloneNative?.chooseDirectory) {
    const blob = new Blob([payload], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `clone-ai-table-${new Date().toISOString().slice(0, 10)}.csv`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
    announce("表格已下载为 CSV。");
    return;
  }
  chooseNativeDirectory("table-export", async (destination) => {
    try {
      const result = await api("/api/tables/export", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ destination, csv: payload }),
      });
      if (window.CloneNative?.revealInFinder) window.CloneNative.revealInFinder(result.path);
      announce(`表格已导出：${result.name}`);
    } catch (error) { announce(error.message, true); }
  });
}

/** Selectable Main Agent models, deduplicated and labeled by model id only. 可选的 Main Agent 模型，去重且只以模型 ID 标注。 */
function selectableModels() {
  const models = [];
  const seen = new Set();
  for (const model of state.modelOptions || []) {
    const label = String(model?.id || model?.label || model?.reference || "").trim();
    if (!label || seen.has(label)) continue;
    const value = String(model?.reference || model?.id || label).trim();
    if (!value) continue;
    seen.add(label);
    models.push({ value, label });
  }
  return models;
}

/**
 * Gateway-declared reasoning levels are the only effort choices. The gateway
 * owns the per-model vocabulary, including feature-like values such as
 * `ultra` and `persistent`; the UI never guesses or maps extra levels.
 * 只展示网关逐模型声明的推理强度。档位词汇由网关决定（包括 `ultra`、`persistent`
 * 这种功能型取值）；界面不猜测、不映射额外档位。
 */
const EFFORT_LEVEL_KEYS = {
  none: "effort-level-none",
  off: "effort-level-off",
  minimal: "effort-level-minimal",
  low: "effort-level-low",
  medium: "effort-level-medium",
  high: "effort-level-high",
  xhigh: "effort-level-xhigh",
  max: "effort-level-max",
  ultra: "effort-level-ultra",
  persistent: "effort-level-persistent",
};

/** A level as the owner reads it, with the exact name sent to the provider. 所有者读到的档位，附带真正发送给 Provider 的名称。 */
function effortLevelLabel(level) {
  const key = EFFORT_LEVEL_KEYS[level];
  const label = key ? t(key) : "";
  return label && label !== key ? `${label} · ${level}` : level;
}

/** The model id part of a saved choice, stripping any profile:: prefix. 已保存选择中的模型 ID 部分，去掉 profile:: 前缀。 */
function modelChoiceId(value) {
  const raw = String(value ?? "").trim();
  const match = /^profile::[^:]+::(.+)$/.exec(raw);
  return match ? match[1] : raw;
}

/** The levels the gateway actually declares for this model; empty when it declares none. 网关为该模型实际声明的档位；未声明时为空。 */
function declaredReasoningLevelsFor(model) {
  const raw = String(model || state.config?.config?.mainAgentModel || "");
  const id = modelChoiceId(raw);
  const gateway = state.gateways.find((candidate) => candidate.id === "magpie");
  const declared = (gateway?.models || []).find((entry) => entry.id === id)?.reasoningLevels;
  return Array.isArray(declared)
    ? declared.filter((level) => typeof level === "string" && level.trim().length > 0).map((level) => level.trim())
    : [];
}

/* ---------- Composer model and effort, saved with the conversation ---------- */
const TURN_CHOICE_STORAGE = "clone-ai:turn-choice:";

/**
 * The conversation the composer currently speaks to. Empty means a new
 * request, which the router has not bound to a conversation yet.
 * 输入框当前对应的对话。空值表示尚未路由到对话的新请求。
 */
function activeConversationId() {
  if (state.composingNew) return "";
  if (state.selectedId === MAIN_CONVERSATION_ID) return MAIN_CONVERSATION_ID;
  const selected = (state.dashboard?.sessions || []).find((session) => session.id === state.selectedId);
  if (selected?.kind === "conversation") return selected.id;
  return selected?.conversationId ?? selected?.parentId ?? "";
}

function readTurnChoice(conversationId) {
  // The daemon's per-conversation record is the source of truth: localStorage
  // is scoped to the ephemeral 127.0.0.1 port and disappears when the daemon
  // restarts. It stays only as a cache for a request not yet bound to a chat.
  // 守护进程的每对话记录是事实来源：localStorage 按临时 127.0.0.1 端口隔离，Daemon 重启
  // 就会消失。它只作为尚未绑定对话的新请求的缓存。
  const served = conversationId ? state.turnChoices[conversationId] : undefined;
  if (served && (served.model || served.effort)) {
    return { model: served.model || "", effort: served.effort || "" };
  }
  try {
    const stored = JSON.parse(localStorage.getItem(`${TURN_CHOICE_STORAGE}${conversationId || "new"}`) || "{}");
    return {
      model: typeof stored.model === "string" ? stored.model : "",
      effort: typeof stored.effort === "string" ? stored.effort : "",
    };
  } catch {
    return { model: "", effort: "" };
  }
}

function writeTurnChoice(conversationId, choice) {
  const key = `${TURN_CHOICE_STORAGE}${conversationId || "new"}`;
  if (!choice.model && !choice.effort) localStorage.removeItem(key);
  else localStorage.setItem(key, JSON.stringify({ model: choice.model || "", effort: choice.effort || "" }));
  if (!conversationId) return;
  if (choice.model || choice.effort) state.turnChoices[conversationId] = { model: choice.model || "", effort: choice.effort || "" };
  else delete state.turnChoices[conversationId];
  void api("/api/main-agent/turn-choice", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ conversationId, model: choice.model || "", effort: choice.effort || "" }),
  }).catch(() => undefined);
}

/** Fill a missing choice from the daemon when a conversation is opened directly. 直接打开对话时从守护进程补齐缺失的选择。 */
async function hydrateTurnChoice(conversationId) {
  if (!conversationId || state.turnChoices[conversationId]) return;
  try {
    const result = await api(`/api/main-agent/turn-choice?conversationId=${encodeURIComponent(conversationId)}`);
    if (result.choice && (result.choice.model || result.choice.effort)) {
      state.turnChoices[conversationId] = result.choice;
      renderComposerChoice();
    }
  } catch {
    // The composer falls back to its local cache. 输入框回退到本地缓存。
  }
}

/** A short translated effort label for the closed trigger; the menu keeps the raw provider name. 闭合触发器用的短强度名；菜单保留 Provider 原始名称。 */
function effortShortLabel(level) {
  const key = EFFORT_LEVEL_KEYS[level];
  const label = key ? t(key) : "";
  return label && label !== key ? label : level;
}

/** One radio row in the combined model/effort column. 合并模型/强度列中的一个单选项。 */
function composerChoiceItemMarkup(kind, value, label, checked) {
  const literal = String(value ?? "").trim();
  if (!literal) return "";
  const attribute = kind === "model" ? "data-composer-choice-model" : "data-composer-choice-effort";
  return `<button type="button" class="composer-choice-item" role="radio" aria-checked="${checked ? "true" : "false"}" ${attribute}="${escape(literal)}" tabindex="${checked ? "0" : "-1"}"><span class="composer-choice-item-label">${escape(label)}</span>${checked ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 4.5 5L19.5 7"/></svg>` : ""}</button>`;
}

/** Configured Main Agent defaults: state.config wins, then the /api/options defaults. 主 Agent 配置默认值：优先 state.config，其次 /api/options 返回的默认值。 */
function composerChoiceDefaults() {
  const config = state.config?.config || {};
  const served = state.modelOptionDefaults || {};
  const model = String(config.mainAgentModel || "").trim() || String(served.model || "").trim();
  const effort = String(config.mainAgentEffort || "").trim() || String(served.effort || "").trim();
  return { model, effort };
}

/**
 * The explicit choice the picker shows: the conversation's saved choice first,
 * then the configured default, then the first selectable model and its first
 * reasoning level. Resolving never persists the fallback.
 * 选择器显示的显式选择：先看对话保存的选择，再看配置默认值，最后是第一个可选模型及其
 * 第一个推理强度。解析回退值绝不会被持久化。
 */
function effectiveComposerChoice(choice) {
  const saved = choice || {};
  const defaults = composerChoiceDefaults();
  const models = selectableModels();
  let model = String(saved.model || "").trim();
  if (!model) model = defaults.model;
  if (!model) model = String(models[0]?.value || "").trim();
  let effort = String(saved.effort || "").trim();
  if (!effort) effort = defaults.effort;
  const levels = model ? declaredReasoningLevelsFor(model) : [];
  if (levels.length === 0) effort = "";
  else if (!levels.includes(effort)) effort = levels[0];
  return { model, effort };
}

/** The model section of the combined column. 合并列中的模型部分。 */
function composerChoiceModelMarkup(choice) {
  const effective = effectiveComposerChoice(choice);
  const currentId = modelChoiceId(effective.model);
  const models = selectableModels().filter((model) => String(model?.value || "").trim());
  const rows = [];
  if (currentId && !models.some((model) => model.value === effective.model || model.label === currentId)) {
    rows.push(composerChoiceItemMarkup("model", effective.model, currentId, true));
  }
  for (const model of models) {
    rows.push(composerChoiceItemMarkup("model", model.value, model.label, effective.model === model.value || currentId === model.label));
  }
  return rows.join("");
}

/** The effort section of the combined column: gateway-declared levels only. 合并列中的强度部分：只列网关声明的档位。 */
function composerChoiceEffortMarkup(choice) {
  const effective = effectiveComposerChoice(choice);
  return declaredReasoningLevelsFor(effective.model)
    .map((level) => composerChoiceItemMarkup("effort", level, effortLevelLabel(level), effective.effort === level))
    .join("");
}

function composerChoiceLabels(choice) {
  const effective = effectiveComposerChoice(choice);
  const models = selectableModels();
  const currentId = modelChoiceId(effective.model);
  const matched = models.find((item) => item.value === effective.model) ?? models.find((item) => item.label === currentId);
  const model = effective.model ? (matched?.label || currentId) : t("composer-select-model");
  const effort = effective.effort ? effortShortLabel(effective.effort) : t("composer-select-effort");
  return {
    model,
    effort,
    fullEffort: effective.effort ? effortLevelLabel(effective.effort) : effort,
  };
}

function composerChoiceAriaLabel(labels) {
  const template = t("composer-choice-aria");
  if (template && template !== "composer-choice-aria") {
    return template.replace("{model}", labels.model).replace("{effort}", labels.effort);
  }
  return `${labels.model} · ${labels.effort}`;
}

/** Render the single model+effort picker with the explicit effective choice. 按显式生效的选择渲染模型+强度单选择器。 */
function renderComposerChoice() {
  const trigger = $("composer-choice-trigger");
  const modelList = $("composer-choice-models");
  const effortList = $("composer-choice-efforts");
  if (!trigger || !modelList || !effortList) return;
  const choice = effectiveComposerChoice(readTurnChoice(activeConversationId()));
  const defaults = composerChoiceDefaults();
  const labels = composerChoiceLabels(choice);
  const modelLabel = $("composer-choice-model-label");
  const effortLabel = $("composer-choice-effort-label");
  if (modelLabel) modelLabel.textContent = labels.model;
  if (effortLabel) effortLabel.textContent = labels.effort;
  trigger.setAttribute("aria-label", composerChoiceAriaLabel(labels));
  trigger.title = `${labels.model} · ${labels.fullEffort}`;
  const models = selectableModels();
  const modelSignature = JSON.stringify([models, choice.model, defaults.model, state.locale]);
  if (modelList.dataset.signature !== modelSignature) {
    modelList.dataset.signature = modelSignature;
    modelList.innerHTML = composerChoiceModelMarkup(choice);
  }
  const effortLevels = declaredReasoningLevelsFor(choice.model);
  const effortSignature = JSON.stringify([effortLevels, choice.model, choice.effort, defaults.effort, state.locale]);
  if (effortList.dataset.signature !== effortSignature) {
    effortList.dataset.signature = effortSignature;
    effortList.innerHTML = composerChoiceEffortMarkup(choice);
  }
}

function setComposerChoiceOpen(open, { focus = true } = {}) {
  const menu = $("composer-choice-menu");
  const trigger = $("composer-choice-trigger");
  if (!menu || !trigger) return;
  const next = Boolean(open);
  state.composerChoiceOpen = next;
  menu.hidden = !next;
  trigger.setAttribute("aria-expanded", String(next));
  if (next) {
    closeContextPopover({ focus: false });
    renderComposerChoice();
    if (focus) {
      const items = [...menu.querySelectorAll(".composer-choice-item")];
      const selected = items.find((item) => item.getAttribute("aria-checked") === "true") ?? items[0];
      if (selected instanceof HTMLElement) selected.focus();
    }
  } else if (focus) {
    trigger.focus();
  }
}

function closeComposerChoice(options) {
  if (state.composerChoiceOpen) setComposerChoiceOpen(false, options);
}

/* ---------- Context usage popover (Claude Code desktop parity) — 上下文用量弹层 ---------- */

function formatContextTokens(value) {
  const count = Math.max(0, Number(value) || 0);
  if (count < 1000) return String(Math.round(count));
  if (count < 1_000_000) return `${(count / 1000).toFixed(1).replace(/\.0$/, "")}K`;
  return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

function contextFallbackWindow() {
  const conversationId = activeConversationId();
  const choice = conversationId ? readTurnChoice(conversationId) : { model: "", effort: "" };
  const modelId = choice.model || state.config?.config?.mainAgentModel || "";
  const catalog = contextWindowCatalog();
  const entry = catalog.find((item) => item.id === modelId) ?? catalog[0];
  const effective = effectiveContextWindowFor(entry?.id || modelId, entry?.maxWindow);
  return { window: Math.max(1, Number(effective.window) || 128_000), compactAt: Math.max(1, Math.round((Number(effective.window) || 128_000) * 0.85)) };
}

/**
 * One snapshot for both the composer ring and the popover. When a manual
 * compaction is newer than the latest turn ledger, its saved history tokens
 * are subtracted from the displayed usage so the popover reflects the cut
 * immediately instead of waiting for the next turn.
 * 输入区圆环与弹层共用一份快照。若手动压缩比最近回合账本更新，就从显示用量中减去节省的历史
 * token，使弹层立即反映切点，而不必等下一回合。
 */
function contextSnapshot() {
  const conversationId = activeConversationId();
  const ledger = state.contextLedger && state.contextLedgerConversation === conversationId && conversationId !== ""
    ? state.contextLedger
    : null;
  const context = ledger?.context ?? null;
  const fallback = contextFallbackWindow();
  if (!context) {
    return {
      hasLedger: false,
      used: 0,
      effectiveUsed: 0,
      window: fallback.window,
      compactAt: fallback.compactAt,
      percent: 0,
      parts: new Map(),
      historySaved: 0,
      source: "bootstrap",
      updatedAt: null,
      ledger: null,
      manual: null,
    };
  }
  const window = Math.max(1, Number(context.window?.effectiveWindow) || fallback.window);
  const compactAt = Math.max(1, Number(context.window?.compactAt) || fallback.compactAt);
  const parts = new Map((context.parts || []).map((part) => [String(part.id), Number(part.estimatedTokens) || 0]));
  const historyTokens = parts.get("history") || 0;
  const manual = ledger.manualCompaction ?? null;
  let historySaved = 0;
  if (manual) {
    const manualAt = Date.parse(String(manual.at ?? ""));
    const contextAt = Date.parse(String(context.at ?? ledger.startedAt ?? ""));
    if (Number.isFinite(manualAt) && (!Number.isFinite(contextAt) || manualAt > contextAt)) {
      const saved = Math.max(0, Number(manual.estimatedTokensBefore) - Number(manual.estimatedTokensAfter));
      historySaved = Math.min(historyTokens, saved);
    }
  }
  const used = Math.max(0, Number(context.estimatedTokens) || 0);
  const effectiveUsed = Math.max(0, used - historySaved);
  return {
    hasLedger: true,
    used,
    effectiveUsed,
    window,
    compactAt,
    percent: Math.round((effectiveUsed / window) * 100),
    parts,
    historySaved,
    source: context.source === "calibrated" ? "calibrated" : "bootstrap",
    updatedAt: String(context.at ?? ledger.startedAt ?? ""),
    ledger,
    manual,
  };
}

function contextCategories(snapshot) {
  const parts = snapshot.parts;
  const sum = (...ids) => ids.reduce((total, id) => total + (parts.get(id) || 0), 0);
  return [
    { key: "messages", tokens: Math.max(0, sum("history") - snapshot.historySaved) },
    { key: "tools", tokens: sum("tools") },
    { key: "mcp", tokens: sum("mcp-tools") },
    { key: "system", tokens: sum("charter", "instructions", "briefing", "system-other") },
    { key: "memory", tokens: sum("memory") },
    { key: "skills", tokens: sum("skills") },
    { key: "user", tokens: sum("user") },
  ].filter((row) => row.tokens > 0);
}

function renderContextTrigger() {
  const trigger = $("context-trigger");
  const label = $("context-trigger-label");
  const ring = $("context-ring-fill");
  if (!(trigger instanceof HTMLElement)) return;
  const snapshot = contextSnapshot();
  const percent = Math.max(0, Math.min(100, Number.isFinite(snapshot.percent) ? snapshot.percent : 0));
  if (ring instanceof SVGElement) {
    const circumference = 2 * Math.PI * 7.2;
    ring.style.strokeDasharray = `${(percent / 100) * circumference} ${circumference}`;
  }
  if (label instanceof HTMLElement) {
    label.textContent = snapshot.hasLedger
      ? `${t("context-trigger-label")} ${Math.max(0, snapshot.percent)}%`
      : t("context-trigger-label");
  }
  trigger.setAttribute(
    "aria-label",
    snapshot.hasLedger ? t("context-trigger-aria").replace("{percent}", String(Math.max(0, snapshot.percent))) : t("context-trigger-label"),
  );
  trigger.dataset.level = snapshot.hasLedger && snapshot.percent >= 85 ? "high" : snapshot.hasLedger && snapshot.percent >= 70 ? "warn" : "";
  trigger.classList.toggle("has-usage", snapshot.hasLedger);
}

function renderContextPopover() {
  const body = $("context-popover-body");
  const sub = $("context-popover-sub");
  if (!(body instanceof HTMLElement)) return;
  const snapshot = contextSnapshot();
  if (sub instanceof HTMLElement) {
    sub.textContent = snapshot.hasLedger
      ? t(snapshot.source === "calibrated" ? "context-popover-sub-calibrated" : "context-popover-sub")
      : "";
  }
  if (!snapshot.hasLedger) {
    body.innerHTML = `<div class="context-empty"><p>${escape(t("context-empty"))}</p><span>${escape(t("context-empty-hint").replace("{window}", snapshot.window.toLocaleString()))}</span></div>`;
    return;
  }
  const window = snapshot.window;
  const used = snapshot.effectiveUsed;
  const percent = Math.max(0, Math.round((used / window) * 100));
  const rows = contextCategories(snapshot);
  const free = Math.max(0, window - used);
  const share = (tokens) => `${((tokens / window) * 100).toFixed(1)}%`;
  const segments = [
    ...rows.map((row) => `<span class="context-seg" data-context-color="${row.key}" style="flex-grow:${Math.max(row.tokens, 1)}"></span>`),
    `<span class="context-seg context-seg--free" style="flex-grow:${Math.max(free, 1)}"></span>`,
  ].join("");
  const rowMarkup = (row) => `<li class="context-row" data-context-row="${row.key}"><span class="context-swatch" data-context-color="${row.key}"></span><span class="context-row-name">${escape(t(`context-row-${row.key === "mcp" ? "mcp-tools" : row.key}`))}</span><span class="context-row-value" title="${row.tokens.toLocaleString()} tokens">${escape(formatContextTokens(row.tokens))}<em>${share(row.tokens)}</em></span></li>`;
  const freeRow = `<li class="context-row context-row--free" data-context-row="free"><span class="context-swatch context-swatch--free"></span><span class="context-row-name">${escape(t("context-row-free"))}</span><span class="context-row-value" title="${free.toLocaleString()} tokens">${escape(formatContextTokens(free))}<em>${share(free)}</em></span></li>`;
  const compactPercent = Math.round((snapshot.compactAt / window) * 100);
  const until = Math.max(0, snapshot.compactAt - used);
  const context = snapshot.ledger.context || {};
  const details = [];
  if (Number(context.tools) > 0) details.push(t("context-detail-tools").replace("{count}", String(context.tools)));
  const turnsInHistory = Number(context.historyTurns) > 0 ? Number(context.historyTurns) : Math.ceil((Number(context.historyMessages) || 0) / 2);
  if (turnsInHistory > 0) details.push(t("context-detail-history").replace("{count}", String(turnsInHistory)));
  const notice = state.contextCompactionNotice
    ? `<p class="context-notice" role="status">${escape(state.contextCompactionNotice)}</p>`
    : "";
  const busy = state.contextCompacting;
  body.innerHTML = `<div class="context-summary"><span class="context-summary-pct">${Math.max(0, percent)}% <small>${escape(t("context-used-label"))}</small></span><span class="context-summary-count" title="${used.toLocaleString()} / ${window.toLocaleString()} tokens">${escape(formatContextTokens(used))} / ${escape(formatContextTokens(window))}</span></div>
    <div class="context-bar" role="img" aria-label="${escape(`${Math.max(0, percent)}% ${t("context-used-label")} · ${formatContextTokens(used)} / ${formatContextTokens(window)}`)}">${segments}</div>
    <div class="context-threshold"><span>${escape(t("context-auto-compact"))}</span><b>${compactPercent}% · ${escape(formatContextTokens(snapshot.compactAt))}</b></div>
    <p class="context-note">${escape(t("context-auto-compact-note"))}</p>
    <ul class="context-rows">${rows.map(rowMarkup).join("")}</ul>
    <div class="context-free">${freeRow}</div>
    ${details.length > 0 ? `<div class="context-details">${details.map((line) => `<span>${escape(line)}</span>`).join("")}</div>` : ""}
    <div class="context-footer"><div class="context-until"><span>${escape(until > 0 ? t("context-until-compact") : t("context-auto-compact-reached"))}</span>${until > 0 ? `<b>${escape(formatContextTokens(until))}</b>` : ""}</div><button class="context-compact-btn" id="context-compact" type="button"${busy ? ' disabled aria-busy="true"' : ""}>${escape(busy ? t("context-compacting") : t("context-compact-action"))}</button></div>
    ${notice}
    <div class="context-updated">${escape(t("context-updated").replace("{time}", snapshot.updatedAt ? time(snapshot.updatedAt) : "—"))}</div>`;
}

function setContextPopoverOpen(open, { focus = true } = {}) {
  const popover = $("context-popover");
  const trigger = $("context-trigger");
  if (!(popover instanceof HTMLElement) || !(trigger instanceof HTMLElement)) return;
  const next = Boolean(open);
  state.contextPopoverOpen = next;
  popover.hidden = !next;
  trigger.setAttribute("aria-expanded", String(next));
  if (next) {
    closeComposerChoice({ focus: false });
    state.contextCompactionNotice = "";
    renderContextPopover();
    void loadContextLedger({ force: true });
    if (focus) {
      const close = $("context-popover-close");
      if (close instanceof HTMLElement) close.focus();
    }
  } else if (focus) {
    trigger.focus();
  }
}

function closeContextPopover(options) {
  if (state.contextPopoverOpen) setContextPopoverOpen(false, options);
}

let contextLedgerRequest = 0;
async function loadContextLedger({ force = false } = {}) {
  const conversationId = activeConversationId();
  if (!conversationId) {
    state.contextLedger = null;
    state.contextLedgerConversation = "";
    renderContextTrigger();
    if (state.contextPopoverOpen) renderContextPopover();
    return;
  }
  if (
    !force
    && state.contextLedgerConversation === conversationId
    && state.contextLedger
    && Date.now() - state.contextLedgerFetchedAt < 1200
  ) return;
  const request = ++contextLedgerRequest;
  try {
    const result = await api(`/api/context/ledger?conversationId=${encodeURIComponent(conversationId)}`);
    if (request !== contextLedgerRequest || activeConversationId() !== conversationId) return;
    state.contextLedger = result;
  } catch {
    if (request !== contextLedgerRequest || activeConversationId() !== conversationId) return;
    state.contextLedger = null;
  }
  state.contextLedgerConversation = conversationId;
  state.contextLedgerFetchedAt = Date.now();
  renderContextTrigger();
  if (state.contextPopoverOpen) renderContextPopover();
}

async function compactActiveConversation() {
  if (state.contextCompacting) return;
  const conversationId = state.contextLedger?.conversationId || activeConversationId();
  if (!conversationId) return;
  state.contextCompacting = true;
  state.contextCompactionNotice = "";
  renderContextPopover();
  try {
    const result = await api("/api/context/compact", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationId }),
    });
    state.contextCompactionNotice = t("context-compacted-notice")
      .replace("{dropped}", String(result.droppedTurns ?? 0))
      .replace("{kept}", String(result.keptTurns ?? 0));
    announce(state.contextCompactionNotice);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    state.contextCompactionNotice = t("context-compaction-failed").replace("{message}", message);
    announce(state.contextCompactionNotice, true);
  } finally {
    state.contextCompacting = false;
    await loadContextLedger({ force: true });
    if (state.contextPopoverOpen) {
      renderContextPopover();
      const compactButton = $("context-compact");
      if (compactButton instanceof HTMLElement && document.activeElement === document.body) compactButton.focus();
    }
  }
}

/** Persist one combined-picker change for the current conversation. 保存当前对话的合并选择器改动。 */
function applyComposerChoice(patch) {
  const current = readTurnChoice(activeConversationId());
  const next = {
    model: Object.prototype.hasOwnProperty.call(patch, "model") ? String(patch.model || "") : current.model,
    effort: Object.prototype.hasOwnProperty.call(patch, "effort") ? String(patch.effort || "") : current.effort,
  };
  writeTurnChoice(activeConversationId(), next);
  renderComposerChoice();
}

async function saveLocale() {
  const locale = $("config-locale")?.value;
  if (locale !== "zh-CN" && locale !== "en") return;
  try {
    await api("/api/config", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ locale }) });
    await refresh({ preserveScroll: true });
  } catch (error) { announce(error.message, true); }
}

function renderAudit(sessions) {
  // The audit list is execution records; a conversation row is a request, not
  // a Run, and belongs in the sidebar and the 主 Agent 回合 tab instead.
  // 审计列表是执行记录；对话行是请求而不是 Run，属于侧栏与"主 Agent 回合"页。
  const records = sessions.filter((session) => session.kind !== "conversation");
  const signature = JSON.stringify(records.map((session) => [session.id, session.title, session.status, session.updatedAt])); if (state.signatures.audit === signature) return; state.signatures.audit = signature; $("audit-session-list").innerHTML = records.length ? records.map((session) => `<article class="audit-session"><div><b>${escape(session.title)}</b><span>${escape(statusMeta(session.status).label)} · ${time(session.updatedAt)}</span></div><button class="audit-open" type="button" data-open-audit-run="${escape(session.id)}">查看记录</button></article>`).join("") : `<div class="memory-empty">还没有可查看的执行记录。</div>`;
}
function renderMemoryCandidates(candidates) {
  const signature = JSON.stringify(candidates || []);
  if (state.signatures.memoryCandidates === signature) return;
  state.signatures.memoryCandidates = signature;
  if (!candidates || !candidates.length) { $("memory-candidates").innerHTML = ""; return; }
  $("memory-candidates").innerHTML = `<h4>待确认的记忆候选（${candidates.length}）</h4><p class="candidates-hint">高置信、已决定且不含敏感信息的候选会自动写入本地记忆库；其余候选留在这里由你决定，提升后写入，拒绝则丢弃。</p>${candidates.map((candidate) => `<article class="memory-card candidate-card"><textarea readonly aria-label="候选记忆内容">${escape(candidate.summary)}</textarea><div class="memory-meta"><span>${escape(candidate.type || "fact")} · ${escape(candidate.confidence)} 置信度</span>${candidate.sensitivity ? `<span>${escape(candidate.sensitivity)}</span>` : ""}<span>引用 ${(candidate.sourceEvidenceIds || []).length} 条证据</span></div><div class="candidate-actions"><button class="approve" type="button" data-promote-candidate="${escape(candidate.id)}">提升为记忆</button><button class="secondary" type="button" data-reject-candidate="${escape(candidate.id)}">拒绝</button></div></article>`).join("")}`;
}
async function decideCandidate(id, action) { try { await api(`/api/memory/candidates/${encodeURIComponent(id)}/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }); await refresh(); announce(action === "promote" ? "候选已提升为正式记忆。" : "候选已拒绝。"); } catch (error) { announce(error.message, true); } }
function renderMemorySearch(results) { $("memory-search-results").innerHTML = results.length ? results.map((match) => `<article class="memory-match"><div><b>${escape(match.summary)}</b><small>匹配：${escape((match.matchedTerms || []).join("、") || "相关上下文")}</small></div><span>${Math.round(match.score * 100)}%</span></article>`).join("") : `<div class="memory-empty">没有找到会被当前检索规则召回的使用中记忆。分身和子 Agent 看到的就是这些结果。</div>`; }

/**
 * The opportunity strip: what the twin noticed without being asked.
 *
 * Cards render above the conversation, not buried in a settings panel —
 * "the twin proactively found you" has to mean you see it where you already
 * are. Accept creates a run (the backend plans and queues it); dismiss
 * removes the card. Both record the decision in the journal.
 *
 * 机会卡片：分身不等人提问时发现的东西。
 *
 * 卡片渲染在对话区上方，而不是埋在设置面板里——“分身主动找你”必须意味着你在
 * 本来就在的地方看到它。接受会创建 Run（后端会规划并入队）；拒绝会移除卡片。
 * 两个决定都记入 Journal。
 */
// A failure card's next action is diagnosis, not another blind run. Repeating
// "accept" created a trail of identical failed sessions and never surfaced why.
// 失败卡片的下一步是诊断，而不是再盲目跑一遍。重复“接受”只会堆出相同失败会话，
// 却从不把原因告诉所有者。
function isFailureCard(card) {
  return card.source === "failed_task";
}

const ISO_TIMESTAMP_PATTERN = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/;
function normalizedCopy(value) { return String(value ?? "").replace(/[。！？!?.]+$/g, "").trim(); }

/** The failure title without the source prefix its chip already names. 去掉芯片已经点名的来源前缀后的失败标题。 */
function failureTitleText(card) {
  return plainPreview(card.title).replace(/^任务需要跟进[：:]\s*/, "").trim();
}

/**
 * The failure card's why-line, said once: the raw ISO timestamp becomes the
 * owner's local date and time, and the trailing sentence that merely restates
 * the title is dropped only when it matches exactly. Any structure the helper
 * does not recognise is kept as written — the card is a diagnostic entry, not
 * a place to rewrite server prose.
 * 失败卡的 why 行只说一遍：原始 ISO 时间变成所有者的本地日期时间；只有与标题完全相同的
 * 结尾复述才删除。助手不认识的任何结构都原样保留——卡片是诊断入口，不是改写后端散文的地方。
 */
function failureWhyText(card) {
  const raw = plainPreview(card.whyNow);
  if (!raw.trim()) return "";
  const withTime = raw.replace(ISO_TIMESTAMP_PATTERN, (match) => {
    const date = new Date(match);
    if (Number.isNaN(date.getTime())) return match;
    return new Intl.DateTimeFormat(state.locale || "zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(date);
  });
  const title = normalizedCopy(failureTitleText(card));
  const sentences = withTime.split("。");
  // A sentence-ending "。" leaves an empty trailing segment; drop it before
  // looking at the last real sentence, or a repeated tail is never seen.
  // 句末的"。"会留下空的尾段；先去掉它，再检查最后一句，否则复述永远看不到。
  while (sentences.length > 0 && !sentences[sentences.length - 1]?.trim()) sentences.pop();
  const last = sentences[sentences.length - 1]?.trim() ?? "";
  if (sentences.length > 1 && last && normalizedCopy(last) === title) sentences.pop();
  const joined = sentences.join("。").trim();
  if (!joined || normalizedCopy(joined) === title) return "";
  return /[。！？!?]$/.test(joined) ? joined : `${joined}。`;
}

function opportunityCardMarkup(card) {
  const failed = isFailureCard(card);
  // The chip already says 任务跟进; keeping the same prefix in the title makes
  // every failure card say it twice.
  // 芯片已经写着“任务跟进”；标题里再保留同样前缀会让每条失败卡说两遍。
  const title = failed ? failureTitleText(card) : plainPreview(card.title);
  const why = failed ? failureWhyText(card) : plainPreview(card.whyNow);
  return `<article class="opportunity-card${failed ? " is-failure" : ""}">
      <div class="opportunity-icon" aria-hidden="true">${failed ? "!" : "✦"}</div>
      <div class="opportunity-copy">
        <div class="opportunity-head"><span class="opportunity-source">${escape(opportunitySourceLabel(card.source))}</span><b>${escape(title)}</b></div>
        ${why ? `<p class="opportunity-why">${escape(why)}</p>` : ""}
        <p class="opportunity-proposal">${escape(plainPreview(card.proposedResult))}</p>
      </div>
      <div class="opportunity-actions">
        <button class="approve" type="button" data-accept-opportunity="${escape(card.id)}">${failed ? "查看原因" : "开始处理"}</button>
        ${failed ? `<button class="secondary" type="button" data-open-failure-settings>Agent 设置</button>` : ""}
        <button class="opportunity-dismiss" type="button" data-dismiss-opportunity="${escape(card.id)}">忽略</button>
      </div>
    </article>`;
}

/**
 * A backlog of failed tasks is one status row, not a stack of identical
 * notices: three cards occupied 205 px of a 1080 px window before the
 * conversation started. The row names the count and the newest failure;
 * expanding restores the cards and their actions. A single failure still
 * shows its card — one alert is information, a wall of them is noise.
 * 一堆失败任务是状态行，不是一叠相同的通知：三张卡片在 1080px 窗口里占掉 205px，对话还
 * 没开始。状态行写明条数与最新一条；展开后恢复卡片与操作。单条失败仍显示卡片——一条是
 * 信息，一堵墙是噪音。
 */
function opportunitiesMarkup(cards, expanded) {
  const failures = cards.filter(isFailureCard);
  const others = cards.filter((card) => !isFailureCard(card));
  const collapsed = failures.length > 1 && !expanded;
  const newest = failures[0];
  // The card title repeats the source label ("任务需要跟进：…"); the summary
  // already names the group, so only the specific failure remains.
  // 卡片标题重复了来源标签（"任务需要跟进：…"）；摘要已经点名分组，所以只留具体失败。
  const newestTitle = newest ? failureTitleText(newest) : "";
  const summary = failures.length > 1
    ? `<button class="opportunity-summary" type="button" data-toggle-opportunities aria-expanded="${expanded ? "true" : "false"}" aria-controls="opportunity-failure-cards">
        <span class="opportunity-icon" aria-hidden="true">!</span>
        <span class="opportunity-summary-copy"><b>任务跟进</b><span>${failures.length} 条待处理${newestTitle ? ` · 最新：${escape(newestTitle)}` : ""}</span></span>
        <span class="opportunity-summary-action">${expanded ? "收起" : "展开"}</span>
      </button>`
    : "";
  // Non-failure opportunities stay visible: a deadline is something to act on,
  // not backlog. Failure cards are always in the DOM so aria-controls resolves
  // and toggling can flip `hidden` in place without moving keyboard focus;
  // a long backlog scrolls instead of pushing the conversation off-screen.
  // 非失败机会始终可见：临近承诺是要行动的事，不是积压。失败卡始终在 DOM 中，这样
  // aria-controls 有目标，切换时可以原地翻转 `hidden` 而不会丢掉键盘焦点；过长的积压
  // 在卡片区内滚动，而不是把对话顶出屏幕。
  const otherCards = others.length
    ? `<div class="opportunity-cards">${others.slice(0, 4).map(opportunityCardMarkup).join("")}</div>`
    : "";
  const failureCards = failures.length
    ? `<div class="opportunity-cards opportunity-cards--failures" id="opportunity-failure-cards"${collapsed ? " hidden" : ""}>${failures.map(opportunityCardMarkup).join("")}</div>`
    : "";
  return `${summary}${otherCards}${failureCards}`;
}

function toggleOpportunities() {
  const expanded = !state.opportunitiesExpanded;
  state.opportunitiesExpanded = expanded;
  const summary = $("opportunity-strip").querySelector("[data-toggle-opportunities]");
  const failureCards = $("opportunity-failure-cards");
  if (!summary || !failureCards) return;
  summary.setAttribute("aria-expanded", expanded ? "true" : "false");
  const action = summary.querySelector(".opportunity-summary-action");
  if (action) action.textContent = expanded ? "收起" : "展开";
  failureCards.hidden = !expanded;
  // Keep the refresh's signature in step with the DOM change it just made.
  // 让刷新使用的签名与刚刚完成的 DOM 变更保持一致。
  state.signatures.opportunities = JSON.stringify([state.opportunities || [], expanded]);
}

function renderOpportunities(cards) {
  state.opportunities = cards;
  const signature = JSON.stringify([cards, state.opportunitiesExpanded]);
  if (state.signatures.opportunities === signature) return;
  state.signatures.opportunities = signature;
  const strip = $("opportunity-strip");
  if (!cards.length) {
    state.opportunitiesExpanded = false;
    strip.hidden = true;
    strip.innerHTML = "";
    return;
  }
  // A background refresh can replace the strip while the summary holds focus;
  // give the new summary the focus back so the keyboard is not dropped on body.
  // 后台刷新可能在摘要持有焦点时换掉整条；把焦点还给新摘要，别让键盘落回 body。
  const restoreFocus = document.activeElement instanceof Element && document.activeElement.closest("[data-toggle-opportunities]") !== null;
  strip.hidden = false;
  strip.innerHTML = opportunitiesMarkup(cards, state.opportunitiesExpanded);
  if (restoreFocus) strip.querySelector("[data-toggle-opportunities]")?.focus();
}

function opportunitySourceLabel(source) { return { deadline: "临近承诺", failed_task: "任务跟进", neglected_goal: "目标提醒", observation: "新观察" }[source] || "机会"; }

async function decideOpportunity(id, action) {
  try {
    const card = (state.opportunities || []).find((candidate) => candidate.id === id);
    if (action === "accept" && card && isFailureCard(card)) {
      const result = await api(`/api/opportunities/${encodeURIComponent(id)}/accept`, { method: "POST" });
      state.signatures.opportunities = null;
      await refresh({ scrollToBottom: false });
      if (result.runId) void selectSession(result.runId);
      announce(result.inspectOnly ? "已打开失败记录；请查看原因后再决定重试。" : "已记录这个决定。");
      return;
    }
    const result = await api(`/api/opportunities/${encodeURIComponent(id)}/${action}`, { method: "POST" });
    state.signatures.opportunities = null;
    await refresh({ scrollToBottom: false });
    announce(action === "accept" ? `已接受。任务 ${String(result.runId || "").slice(0, 8)} 已开始准备。` : "已记录这个决定。");
  } catch (error) { announce(error.message, true); }
}

const MEMORY_TYPES = [["preference", "偏好"], ["fact", "事实"], ["decision", "决定"], ["procedure", "流程"], ["commitment", "承诺"]];
const MEMORY_SENSITIVITIES = [["private", "私有"], ["public", "公开"], ["secret", "机密"]];
function options(pairs, selected) { return pairs.map(([value, label]) => `<option value="${value}" ${value === selected ? "selected" : ""}>${label}</option>`).join(""); }

function renderLibrary(library) {
  state.library = library;
  // Never redraw a field the owner is typing into: the .md content is
  // long-form prose, and losing a half-written paragraph to a background poll
  // is the fastest way to make an editor untrustworthy. The guard is limited
  // to text entry — a focused button is not an edit in progress, and treating
  // it as one would freeze the panel until the owner clicked elsewhere.
  const activeElement = document.activeElement;
  const editing = activeElement instanceof HTMLInputElement || activeElement instanceof HTMLTextAreaElement;
  if (editing && activeElement.closest("#library-list, #library-new-content, #library-new-summary, .memory-tools")) return;
  const signature = JSON.stringify(library);
  if (state.signatures.library === signature) return;
  state.signatures.library = signature;
  const stats = library.stats || { active: 0, archived: 0, total: 0, pending: 0, contentDirectory: "" };
  $("library-overview").innerHTML = `<button type="button" class="memory-stat" data-memory-filter="active" aria-pressed="false"><b>${stats.active}</b><span>使用中</span></button><button type="button" class="memory-stat" data-memory-filter="archived" aria-pressed="false"><b>${stats.archived}</b><span>已归档</span></button><button type="button" class="memory-stat" data-memory-focus="memory-candidates"><b>${stats.pending}</b><span>待确认候选</span></button><article class="memory-stat file-stat"><b>.md</b><span>${escape(stats.contentDirectory || "-")}</span></article>`;
  const memories = library.memories || [];
  const conflicts = (library.conflicts || []).map((item) => `<article class="memory-card"><b>${escape(t("memory-conflict"))}</b><p>${escape(item.summary)}</p><button class="secondary" type="button" data-memory-conflict="${escape(item.id)}">${escape(t("memory-keep-file"))}</button></article>`).join("");
  const cards = memories.length ? memories.map((item) => `<article class="memory-card library-card" data-library-card="${escape(item.id)}">
    <input class="library-summary" type="text" value="${escape(item.summary)}" data-library-summary="${escape(item.id)}" aria-label="记忆摘要"/>
    <textarea class="library-content" data-library-content="${escape(item.id)}" aria-label="记忆正文" rows="4">${escape(item.content || "")}</textarea>
    <div class="memory-meta">
      <select data-library-type="${escape(item.id)}" aria-label="类型">${options(MEMORY_TYPES, item.type)}</select>
      <select data-library-sensitivity="${escape(item.id)}" aria-label="敏感度">${options(MEMORY_SENSITIVITIES, item.sensitivity)}</select>
      <select class="memory-status" data-library-status="${escape(item.id)}" aria-label="状态"><option value="active" ${item.status === "active" ? "selected" : ""}>使用中</option><option value="archived" ${item.status === "archived" ? "selected" : ""}>已归档</option></select>
      <span>${escape(item.confidence)} 置信度</span>
      <span>召回 ${item.accessCount || 0} 次</span>
      ${item.sourceRunId && item.sourceRunId !== "owner" ? `<button class="memory-source" type="button" data-open-memory-source="${escape(item.sourceRunId)}">查看来源</button>` : `<span>由你写入</span>`}
      <span class="library-file">${escape(item.id)}.md</span>
      <button class="memory-save" type="button" data-save-library="${escape(item.id)}">保存</button>
    </div>
  </article>`).join("") : `<div class="memory-empty">记忆库还是空的。写下一条你希望分身长期记住的偏好、边界或事实——它会成为一个你随时可以打开和修改的 .md 文件。</div>`;
  $("library-list").innerHTML = conflicts + cards;
  if (library.syncError) announce(`磁盘上的记忆文件读取失败：${library.syncError}`, true);
}

async function saveLibraryMemory(id) {
  const pick = (attribute) => document.querySelector(`[data-library-${attribute}="${CSS.escape(id)}"]`);
  const body = {
    summary: pick("summary").value,
    content: pick("content").value,
    type: pick("type").value,
    sensitivity: pick("sensitivity").value,
    status: pick("status").value,
  };
  const button = document.querySelector(`[data-save-library="${CSS.escape(id)}"]`);
  if (button) button.disabled = true;
  try {
    await api(`/api/memory/governed/${encodeURIComponent(id)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    state.signatures.library = null;
    await refresh();
    announce("记忆已保存，对应的 .md 文件也已更新。");
  } catch (error) { announce(error.message, true); } finally { if (button) button.disabled = false; }
}
async function keepMemoryFile(id) { if (!(await confirmDialog(t("memory-keep-confirm"), t("memory-keep-file")))) return; try { await api(`/api/memory/governed/conflicts/${encodeURIComponent(id)}/keep-file`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirmDiscardPendingChange: true }) }); await refresh(); announce(t("memory-conflict-resolved")); } catch (error) { announce(error.message, true); } }

async function createLibraryMemory() {
  const summary = $("library-new-summary").value.trim();
  if (summary.length < 3) { announce("请写下一条至少三个字的摘要。", true); return; }
  const button = $("library-create");
  button.disabled = true;
  try {
    await api("/api/memory/governed", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ summary, content: $("library-new-content").value.trim(), type: $("library-new-type").value, sensitivity: $("library-new-sensitivity").value }) });
    $("library-new-summary").value = "";
    $("library-new-content").value = "";
    state.signatures.library = null;
    await refresh();
    announce("已写入记忆库。");
  } catch (error) { announce(error.message, true); } finally { button.disabled = false; }
}

function renderContext(context) {
  state.context = context;
  const signature = JSON.stringify(context);
  if (state.signatures.context === signature) return;
  state.signatures.context = signature;
  const compactions = context.compactions || [];
  // entriesOutOfContext is the headline: it is the part of the conversation the
  // model can no longer see but that search_history can still reach.
  $("context-overview").innerHTML = `<article class="memory-stat"><b>${context.messageEntries || 0}</b><span>历史消息</span></article><article class="memory-stat"><b>${compactions.length}</b><span>压缩次数</span></article><article class="memory-stat"><b>${context.entriesOutOfContext || 0}</b><span>已压缩出上下文</span></article><article class="memory-stat file-stat"><b>jsonl</b><span>${escape(context.directory || "-")}</span></article>`;
  $("context-compactions").innerHTML = compactions.length ? `<h4>压缩记录</h4><p class="candidates-hint">每一次压缩都写下了一段摘要，被摘要掉的原文仍在磁盘上，可以被搜索回来。</p>${compactions.map((item) => `<article class="memory-card"><div class="memory-meta"><span>${escape(String(item.at || "").slice(0, 16).replace("T", " "))}</span><span>压缩前约 ${item.tokensBefore || 0} tokens</span></div><p class="context-summary">${escape(item.summaryPreview || "（没有摘要文本）")}</p></article>`).join("")}` : `<div class="memory-empty">还没有发生过压缩。对话仍然完整地在模型上下文里。</div>`;
  const conversations = context.conversations || [];
  $("context-conversations").innerHTML = conversations.length ? `<h4>对话（${conversations.length}）</h4>${conversations.map((item) => `<article class="memory-card"><div class="memory-meta">${item.active ? `<span class="context-active">当前对话</span>` : ""}<span>${item.messages} 条消息</span><span>${time(item.updatedAt)}</span></div><p class="context-summary">${escape(item.preview || "（没有预览）")}</p></article>`).join("")}` : "";
}

function renderContextSearch(excerpts) {
  $("context-search-results").innerHTML = excerpts.length ? excerpts.map((item) => `<article class="memory-match context-match"><div><b>${escape(item.speaker)} · ${escape(String(item.at || "").slice(0, 16).replace("T", " "))}${item.outOfContext ? " · 已压缩出上下文" : ""}</b><small>${escape(item.excerpt)}</small></div><span>${Math.round(item.score * 100)}%</span></article>`).join("") : `<div class="memory-empty">完整历史里没有匹配的内容。</div>`;
}

async function searchContextHistory(query) { try { renderContextSearch((await api(`/api/context/search?q=${encodeURIComponent(query)}`)).excerpts || []); } catch (error) { announce(error.message, true); } }
function welcomeMarkup() {
  return `<div class="welcome">
    <div class="welcome-copy">
      <span class="welcome-eyebrow">${escape(t("new-session"))}</span>
      <h2>今天想推进什么？</h2>
      <p>直接描述目标，或贴一段上下文。我会先拆解、准备和验证；会影响外部世界的动作会先停下来问你。</p>
      <p class="welcome-routing">${escape(t("welcome-routing"))}</p>
    </div>
    <div class="starter-grid" id="welcome-starters" aria-live="polite"></div>
  </div>`;
}
/** Inline Markdown inside a table cell: the same escape-first path as a message. 表格单元格内的行内 Markdown：与消息相同的先转义路径。 */
function mdInline(value) {
  // A literal <br> written in a cell is a line break inside that cell. 单元格里字面写出的 <br> 是该单元格内的换行。
  return mdInlineText(value).replace(/&lt;br\s*\/?&gt;/gi, "<br>");
}
/**
 * Escapes raw inline Markdown text and adds only the inline marks the renderer
 * promises: code spans and bold. Code spans are masked before escaping so an
 * asterisk pair inside `code` stays literal.
 * 转义原始行内 Markdown 文本，只添加渲染器承诺的行内标记：行内代码与粗体。代码段在转义前
 * 先被遮罩，因此 `code` 里的星号对保持字面。
 */
function mdInlineText(value) {
  // Mask code spans with placeholders before the bold pass so a bold phrase may
  // wrap inline code (`**run \`npm test\`**`) without its opening and closing
  // asterisks landing in separate fragments. Asterisks inside code stay literal.
  // 粗体处理前先用占位符遮住代码段，使粗体可以包住行内代码（`**run \`npm test\`**`），
  // 不会让开头与结尾的星号落到两个分片里；代码内部的星号仍保持字面。
  const codes = [];
  const masked = String(value ?? "").replace(/`([^`\n]+)`/g, (match, code) => {
    const index = codes.push(`<code class="md-inline">${escape(code)}</code>`) - 1;
    return `%%MDCODE${index}%%`;
  });
  return escape(masked)
    .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
    .replace(/\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)/g, '<a class="md-link" href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/%%MDCODE(\d+)%%/g, (match, index) => codes[Number(index)] ?? "");
}
/**
 * Splits a GFM table row on unescaped pipes. A leading or trailing pipe is
 * optional and does not create an empty cell; `\|` is a literal pipe.
 * 按未转义的竖线切分 GFM 表格行。首尾竖线可选，且不会产生空单元格；`\|` 是字面竖线。
 */
function splitTableRow(line) {
  const cells = [];
  let current = "";
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (character === "\\" && line[index + 1] === "|") { current += "|"; index += 1; continue; }
    if (character === "|") { cells.push(current); current = ""; continue; }
    current += character;
  }
  cells.push(current);
  if (line.trimStart().startsWith("|")) cells.shift();
  if (line.trimEnd().endsWith("|") && !line.trimEnd().endsWith("\\|") && cells.length > 0) cells.pop();
  return cells.map((cell) => cell.trim());
}
/** GFM delimiter row → per-column alignment, or undefined when the row is not one. 分隔行 → 每列对齐，或 undefined 表示不是分隔行。 */
function tableAlignments(line) {
  if (!line.includes("|")) return undefined;
  const cells = splitTableRow(line);
  if (cells.length === 0) return undefined;
  const alignments = [];
  for (const cell of cells) {
    if (!/^:?-+:?$/.test(cell)) return undefined;
    alignments.push(cell.startsWith(":") && cell.endsWith(":") ? "center" : cell.endsWith(":") ? "right" : cell.startsWith(":") ? "left" : undefined);
  }
  return alignments;
}
/**
 * Lifts GFM table blocks out of the source before the inline pass. A table is a
 * header row, a delimiter row with the same cell count, and body rows up to the
 * next blank line. The caller restores the placeholders after escaping.
 * 在行内渲染之前把 GFM 表格块取出：表头行、单元格数相同的分隔行，以及直到下一个空行为止的
 * 数据行。调用方在转义之后恢复占位符。
 */
function extractMarkdownTables(source) {
  const lines = source.split("\n");
  const tables = [];
  const kept = [];
  for (let index = 0; index < lines.length; index += 1) {
    const header = lines[index] ?? "";
    const delimiter = lines[index + 1] ?? "";
    const alignments = header.includes("|") ? tableAlignments(delimiter) : undefined;
    if (alignments !== undefined) {
      const headerCells = splitTableRow(header);
      if (headerCells.length > 0 && headerCells.length === alignments.length) {
        const rows = [];
        let cursor = index + 2;
        while (cursor < lines.length && (lines[cursor] ?? "").trim() !== "" && (lines[cursor] ?? "").includes("|")) {
          rows.push(splitTableRow(lines[cursor] ?? ""));
          cursor += 1;
        }
        tables.push({ alignments, header: headerCells, rows });
        kept.push(`\u0000TABLE${tables.length - 1}\u0000`);
        index = cursor - 1;
        continue;
      }
    }
    kept.push(lines[index] ?? "");
  }
  return { source: kept.join("\n"), tables };
}
/** The plain text of a cell for CSV: markup is flattened, line breaks survive. 供 CSV 使用的单元格纯文本：标记压平，换行保留。 */
function tableCellText(value) {
  return String(value ?? "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .trim();
}
function csvCell(value) {
  const text = tableCellText(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
/** 单元格内容的视觉宽度：中日韩/全角字符记 1，其余字符约记 0.55（供列宽分配用）。 */
function markdownCellWidth(value) {
  const text = tableCellText(value).replace(/\s+/g, " ").trim();
  let width = 0;
  for (const ch of text) width += ch.codePointAt(0) >= 0x2e80 ? 1 : 0.55;
  return width;
}
/** 每列的百分比宽度：取该列平均内容宽度的平方根来分配，避免长文本列把短列压成一两个字。 */
function markdownColumnWidths(table) {
  const count = table.header.length;
  if (count < 2) return [];
  const weights = [];
  for (let index = 0; index < count; index += 1) {
    const widths = table.rows.map((row) => markdownCellWidth(row[index] ?? ""));
    widths.push(markdownCellWidth(table.header[index] ?? ""));
    const mean = widths.reduce((sum, value) => sum + value, 0) / Math.max(1, widths.length);
    weights.push(Math.sqrt(Math.max(3, mean)));
  }
  const total = weights.reduce((sum, value) => sum + value, 0);
  const shares = weights.map((value) => Math.min(80, Math.max(8, Math.round((value / total) * 100))));
  const drift = 100 - shares.reduce((sum, value) => sum + value, 0);
  shares[shares.indexOf(Math.max(...shares))] += drift;
  return shares;
}
function markdownTableMarkup(table) {
  const alignment = (index) => table.alignments[index] ? ` md-table-cell--${table.alignments[index]}` : "";
  const widths = markdownColumnWidths(table);
  const colgroup = widths.length ? `<colgroup>${widths.map((width) => `<col style="width:${width}%">`).join("")}</colgroup>` : "";
  const head = table.header.map((cell, index) => `<th class="md-table-cell${alignment(index)}">${mdInline(cell)}</th>`).join("");
  const body = table.rows.map((row) => `<tr>${table.header.map((_, index) => `<td class="md-table-cell${alignment(index)}">${mdInline(row[index] ?? "")}</td>`).join("")}</tr>`).join("");
  const csv = [table.header, ...table.rows].map((row) => table.header.map((_, index) => csvCell(row[index] ?? "")).join(",")).join("\n");
  // The CSV rides on the button so the click handler needs no table registry:
  // escaped into an attribute, it survives every re-render of the message.
  // Newlines become character references because the message pass turns literal
  // newlines into <br> after this markup is restored; the DOM decodes them back.
  // CSV 随按钮保存，点击处理无需表格注册表：转义进属性后，它能在消息的每次重渲染中存活。
  // 换行变成字符引用，因为在这段标记恢复之后，消息渲染会把字面换行变成 <br>；DOM 会解码回来。
  const csvAttribute = escape(csv).replace(/\n/g, "&#10;").replace(/\r/g, "&#13;");
  return `<div class="md-table-wrap"><div class="md-table-tools"><button class="md-table-export" type="button" data-export-table data-export-csv="${csvAttribute}" title="导出 CSV（Excel 可直接打开）" aria-label="导出这张表为 CSV">导出 CSV</button></div><div class="md-table-scroll"><table class="md-table">${colgroup}<thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div></div>`;
}
/**
 * A small, truthful diff renderer for fenced `diff` blocks. It marks added,
 * removed, hunk and context lines; it does not pretend to be a code editor or
 * invent line numbers the tool did not return.
 * fenced `diff` 块的小而诚实的渲染器。它标记新增、删除、hunk 与上下文行；不冒充代码
 * 编辑器，也不编造工具没有返回的行号。
 */
function diffMarkup(code) {
  const lines = String(code ?? "").replace(/^\n+|\n+$/g, "").split("\n");
  return `<div class="md-diff" role="group" aria-label="代码差异"><div class="md-diff__head"><span>diff</span><span>${lines.length} 行</span></div><pre class="md-diff__body">${lines.map((line) => {
    const tone = line.startsWith("+") && !line.startsWith("+++") ? "added"
      : line.startsWith("-") && !line.startsWith("---") ? "removed"
        : line.startsWith("@@") ? "hunk"
          : "context";
    return `<span class="md-diff__line md-diff__line--${tone}">${escape(line) || " "}</span>`;
  }).join("")}</pre></div>`;
}
/**
 * Leading-space count of one line, used to tell nested content from siblings.
 * 一行的前导空格数，用于区分嵌套内容与同级内容。
 */
function mdIndentOf(line) {
  return /^\s*/.exec(String(line ?? ""))[0].length;
}
/**
 * Recognises a bullet or numbered list marker. Returns its kind, indentation,
 * ordinal and where its text starts, or null when the line is not a list item.
 * 识别项目符号或编号列表标记，返回类型、缩进、序号与正文起点；该行不是列表项时返回 null。
 */
function mdListMarker(line) {
  const text = String(line ?? "");
  const unordered = /^(\s*)([-*+])(\s+)(.*)$/.exec(text);
  if (unordered) {
    const width = 1 + unordered[3].length;
    return { ordered: false, indent: unordered[1].length, number: 1, contentIndent: unordered[1].length + width, text: unordered[4] };
  }
  const ordered = /^(\s*)(\d{1,9})([.)])(\s+)(.*)$/.exec(text);
  if (ordered) {
    const width = ordered[2].length + 1 + ordered[4].length;
    return { ordered: true, indent: ordered[1].length, number: Number(ordered[2]), contentIndent: ordered[1].length + width, text: ordered[5] };
  }
  return null;
}
/**
 * The block a single line opens, checked before a paragraph may swallow it.
 * An empty string means the line is ordinary paragraph text.
 * 单行开启的块类型，在段落吞并它之前检查。空字符串表示普通段落文本。
 */
function mdBlockKind(line) {
  const text = String(line ?? "");
  const trimmed = text.trim();
  if (trimmed.startsWith("\u0000BLOCK") || trimmed.startsWith("\u0000TABLE")) return "placeholder";
  if (/^\s{0,3}#{1,6}\s+/.test(text)) return "heading";
  if (/^\s{0,3}>/.test(text)) return "quote";
  if (/^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/.test(text)) return "rule";
  if (mdListMarker(text)) return "list";
  return "";
}
const mdCodeCopyTimers = new WeakMap();
function markdownCodeCopyIcon(copied) {
  const paths = copied
    ? '<path d="M20 6 9 17l-5-5"/>'
    : '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>';
  return `<svg class="md-copy-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
}
function markdownCodeCopyButtonMarkup() {
  return `<button class="md-copy" type="button" data-copy-code aria-label="复制代码" title="复制代码">${markdownCodeCopyIcon(false)}</button><span class="md-copy-status sr-only" role="status" aria-live="polite"></span>`;
}
function setMarkdownCodeCopyState(button, copied) {
  if (copied) button.dataset.copied = "true";
  else delete button.dataset.copied;
  button.innerHTML = markdownCodeCopyIcon(copied);
  const label = copied ? "已复制" : "复制代码";
  button.setAttribute("aria-label", label);
  button.setAttribute("title", label);
  const status = button.parentElement?.querySelector(".md-copy-status");
  if (status) status.textContent = copied ? "已复制" : "";
}
async function copyMarkdownCode(button) {
  if (!button || button.dataset.copying === "true") return;
  const code = button.parentElement?.querySelector("code, .md-diff__body");
  const text = String(code?.textContent ?? "");
  if (text.length === 0) {
    announce("还没有可复制的内容。", true);
    return;
  }
  button.dataset.copying = "true";
  try {
    await navigator.clipboard.writeText(text);
    setMarkdownCodeCopyState(button, true);
    const previous = mdCodeCopyTimers.get(button);
    if (previous !== undefined) window.clearTimeout(previous);
    const timer = window.setTimeout(() => {
      mdCodeCopyTimers.delete(button);
      if (button.isConnected) setMarkdownCodeCopyState(button, false);
    }, 1500);
    mdCodeCopyTimers.set(button, timer);
  } catch {
    announce("复制失败，请手动选中代码复制。", true);
  } finally {
    delete button.dataset.copying;
  }
}
/**
 * Lifts fenced code blocks out of the source before block parsing. A fence that
 * never closes — the streaming case — runs to the end of the text, so a partial
 * answer shows its code block instead of raw backticks. The placeholder keeps
 * the fence's indentation so a block nested in a list item stays inside that item.
 * 在块解析之前把围栏代码块取出。始终未闭合的围栏（流式场景）一直延伸到文本末尾，半成品
 * 回答因此显示代码块而非原始反引号。占位符保留围栏的缩进，嵌套在列表项里的代码块仍留在该项内。
 */
function extractMarkdownFences(source) {
  const lines = String(source ?? "").split("\n");
  const blocks = [];
  const kept = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const open = /^(\s*)(`{3,}|~{3,})\s*([\w.+#-]*)\s*$/.exec(line);
    if (!open) { kept.push(line); index += 1; continue; }
    const fence = open[2];
    const body = [];
    index += 1;
    while (index < lines.length) {
      const candidate = lines[index] ?? "";
      const close = /^\s*(`{3,}|~{3,})\s*$/.exec(candidate);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) { index += 1; break; }
      body.push(candidate);
      index += 1;
    }
    const code = body.join("\n").replace(/^\n+|\n+$/g, "");
    const language = String(open[3] ?? "").toLowerCase();
    const markup = language === "diff"
      ? diffMarkup(code)
      : `<pre class="md-code"><code>${escape(code)}</code></pre>`;
    const wrapperClass = language === "diff" ? "md-code-wrap md-code-wrap--diff" : "md-code-wrap";
    blocks.push(`<div class="${wrapperClass}">${markdownCodeCopyButtonMarkup()}${markup}</div>`);
    kept.push(`${open[1]}\u0000BLOCK${blocks.length - 1}\u0000`);
  }
  return { source: kept.join("\n"), blocks };
}
/**
 * Parses Markdown lines into block nodes. Recursion is how a list item or a
 * blockquote carries nested blocks without newline hacks.
 * 把 Markdown 行解析成块节点。递归让列表项或引用承载嵌套块，不再靠换行符拼凑。
 */
function mdParseBlocks(lines) {
  const nodes = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (line.trim() === "") { index += 1; continue; }
    const kind = mdBlockKind(line);
    if (kind === "placeholder") {
      nodes.push({ type: "raw", html: line.trim() });
      index += 1;
      continue;
    }
    if (kind === "rule") {
      nodes.push({ type: "rule" });
      index += 1;
      continue;
    }
    if (kind === "heading") {
      const heading = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(line);
      nodes.push({ type: "heading", level: Math.min(heading[1].length, 4), text: heading[2] });
      index += 1;
      continue;
    }
    if (kind === "quote") {
      const inner = [];
      while (index < lines.length) {
        const quoted = /^\s{0,3}>\s?(.*)$/.exec(lines[index] ?? "");
        if (!quoted) break;
        inner.push(quoted[1]);
        index += 1;
      }
      nodes.push({ type: "quote", blocks: mdParseBlocks(inner) });
      continue;
    }
    if (kind === "list") {
      const parsed = mdParseList(lines, index);
      nodes.push(parsed.node);
      index = parsed.next;
      continue;
    }
    // Paragraph: ordinary lines up to a blank line or a line that opens a block.
    // 段落：普通行一直收集到空行或开启新块的行为止。
    const paragraph = [];
    while (index < lines.length) {
      const text = lines[index] ?? "";
      if (text.trim() === "") break;
      if (paragraph.length > 0 && mdBlockKind(text) !== "") break;
      paragraph.push(text.trim());
      index += 1;
    }
    nodes.push({ type: "paragraph", lines: paragraph });
  }
  return nodes;
}
/**
 * Parses one list starting at `start`. Continuation lines — indented or lazy —
 * stay inside their item, blank lines decide tight versus loose, and nested
 * lists are parsed recursively from their own indentation.
 * 从 `start` 开始解析一个列表。续行（缩进或懒惰续行）留在所属列表项内，空行决定紧凑还是
 * 宽松，嵌套列表按自身缩进递归解析。
 */
function mdParseList(lines, start) {
  const first = mdListMarker(lines[start]);
  const baseIndent = first.indent;
  const ordered = first.ordered;
  const items = [];
  let loose = false;
  let cursor = start;
  while (cursor < lines.length) {
    const marker = mdListMarker(lines[cursor]);
    if (!marker || marker.indent !== baseIndent || marker.ordered !== ordered) break;
    const contentIndent = marker.contentIndent;
    const content = [marker.text];
    cursor += 1;
    while (cursor < lines.length) {
      const line = lines[cursor] ?? "";
      if (line.trim() === "") {
        let look = cursor;
        while (look < lines.length && (lines[look] ?? "").trim() === "") look += 1;
        if (look >= lines.length) { cursor = look; break; }
        const following = lines[look] ?? "";
        const sibling = mdListMarker(following);
        if (sibling && sibling.indent === baseIndent && sibling.ordered === ordered) {
          loose = true;
          cursor = look;
          break;
        }
        if (mdIndentOf(following) >= contentIndent) {
          loose = true;
          content.push("");
          cursor = look;
          continue;
        }
        cursor = look;
        break;
      }
      const sibling = mdListMarker(line);
      if (sibling && sibling.indent === baseIndent) break;
      const indent = mdIndentOf(line);
      if (indent >= contentIndent) {
        content.push(line.slice(contentIndent));
        cursor += 1;
        continue;
      }
      if (indent > baseIndent) {
        content.push(line.slice(indent));
        cursor += 1;
        continue;
      }
      if (mdBlockKind(line) === "") {
        // Lazy continuation: a plain wrapped line belongs to this item. 懒惰续行：普通折行属于当前列表项。
        content.push(line.trim());
        cursor += 1;
        continue;
      }
      break;
    }
    // Drop trailing blank lines from the item's content. 去掉列表项内容末尾的空行。
    while (content.length > 1 && content[content.length - 1].trim() === "") content.pop();
    items.push(content);
  }
  return { node: { type: "list", ordered, start: first.number, loose, items }, next: cursor };
}
/**
 * Renders parsed blocks to HTML. Tight list items print their paragraphs inline
 * so a compact list reads as compact; loose items keep paragraph spacing.
 * 把解析后的块渲染成 HTML。紧凑列表项的段落内联输出，紧凑列表读起来仍然紧凑；宽松列表项
 * 保留段落间距。
 */
function mdRenderBlocks(nodes, options) {
  const inList = options?.inList === true;
  const tight = options?.tight === true;
  return nodes.map((node) => {
    if (node.type === "raw") return node.html;
    if (node.type === "rule") return '<hr class="md-rule">';
    if (node.type === "heading") return `<h${node.level} class="md-heading">${mdInlineText(node.text)}</h${node.level}>`;
    if (node.type === "paragraph") {
      // A hard-wrapped list item reads as one flowing paragraph; a top-level
      // paragraph keeps the author's line breaks as <br>.
      // 折行的列表项读作一个流动段落；顶层段落保留作者的换行，输出为 <br>。
      const inline = mdInlineText(node.lines.join(inList ? " " : "\n")).replace(/\n/g, "<br>");
      return tight && inList ? inline : `<p>${inline}</p>`;
    }
    if (node.type === "quote") {
      const inner = mdRenderBlocks(node.blocks, { inList: false, tight: false });
      return inner ? `<blockquote class="md-quote">${inner}</blockquote>` : "";
    }
    if (node.type === "list") {
      const tag = node.ordered ? "ol" : "ul";
      const start = node.ordered && node.start !== 1 ? ` start="${node.start}"` : "";
      const className = node.ordered ? "md-list md-list--ordered" : "md-list";
      const items = node.items
        .map((content) => `<li>${mdRenderBlocks(mdParseBlocks(content), { inList: true, tight: !node.loose })}</li>`)
        .join("");
      return `<${tag} class="${className}"${start}>${items}</${tag}>`;
    }
    return "";
  }).join("");
}
/**
 * Renders Markdown as semantic blocks — paragraphs, lists, headings, quotes,
 * fenced code and tables — escaping every piece of raw text before any inline
 * markup is added. Fenced code and tables leave the source first so their
 * generated markup is restored after the text pass and never escaped with it.
 * 把 Markdown 渲染成语义块——段落、列表、标题、引用、围栏代码与表格——所有原始文本在添加任何
 * 行内标记之前先转义。围栏代码与表格先离开源文本，它们生成的标记在文本处理之后恢复，
 * 不会随正文一起被转义。
 */
function richText(value) {
  const fenced = extractMarkdownFences(String(value ?? "").replace(/\r\n?/g, "\n"));
  const extracted = extractMarkdownTables(fenced.source);
  const html = mdRenderBlocks(mdParseBlocks(extracted.source.split("\n")), { inList: false, tight: false });
  return html
    .replace(/\u0000TABLE(\d+)\u0000/g, (match, index) => markdownTableMarkup(extracted.tables[Number(index)] ?? { alignments: [], header: [], rows: [] }))
    .replace(/\u0000BLOCK(\d+)\u0000/g, (match, index) => fenced.blocks[Number(index)] ?? "");
}
/**
 * Closes an unfinished inline code or bold span at the end of a streaming line,
 * but only when it already has text after its opening delimiter.
 * 在流式行的末尾补全未写完的行内代码或粗体段，仅当开头分隔符之后已经有文字时。
 */
function mdCloseStreamingInline(line) {
  let result = String(line ?? "");
  if ((result.match(/`/g) ?? []).length % 2 === 1) {
    const last = result.lastIndexOf("`");
    if (last >= 0 && last < result.length - 1) result += "`";
  }
  if ((result.match(/\*\*/g) ?? []).length % 2 === 1) {
    const last = result.lastIndexOf("**");
    if (last >= 0 && last + 2 < result.length) result += "**";
  }
  return result;
}
/**
 * Streaming replies arrive a few tokens at a time. Render the partial text with
 * the same safe Markdown pass as the finished reply so bullets, bold text and
 * code blocks never flash as raw markup. An unclosed fence renders as a code
 * block to the end of the text, and an unfinished bold or inline code span on
 * the last line is closed just for display until its delimiter arrives.
 * 流式回复每次只到几个 token。用与完成回复相同的安全 Markdown 渲染处理半成品，这样列表、
 * 粗体与代码块不会先以原始标记闪现。未闭合的围栏会渲染为直到文本末尾的代码块，最后一行
 * 尚未写完的粗体或行内代码仅在显示时临时补齐，等真正的分隔符到达。
 */
function streamingRichText(value) {
  const lines = String(value ?? "").replace(/\r\n?/g, "\n").split("\n");
  let openFence = "";
  for (const line of lines) {
    const fence = /^\s*(`{3,}|~{3,})\s*[\w.+#-]*\s*$/.exec(line);
    if (!fence) continue;
    if (openFence === "") openFence = fence[1];
    else if (fence[1][0] === openFence[0] && fence[1].length >= openFence.length) openFence = "";
  }
  if (openFence === "" && lines.length > 0) lines[lines.length - 1] = mdCloseStreamingInline(lines[lines.length - 1] ?? "");
  return richText(lines.join("\n"));
}
function messageMarkup(message) {
  const clone = message.role === "clone";
  const text = String(message.text ?? "").trim();
  if (!text) return "";
  const tone = message.tone ? ` ${message.tone}` : "";
  const collapsible = clone && text.length > 480;
  // The owner pastes task briefs, not prose: headings, lists, inline code and
  // bold must render instead of arriving as literal markdown. richText escapes
  // its input first, so a message cannot inject markup.
  // 所有者粘贴的是任务说明而不是散文：标题、列表、行内代码与粗体应当渲染，而不是以字面
  // Markdown 出现。richText 先转义输入，因此消息不能注入标记。
  const body = richText(text);
  // The conversation reads like Codex: the owner is a compact right-aligned
  // instruction, while the agent's work stays in the main reading column.
  // 对话按 Codex 的方式排版：所有者指令靠右且紧凑，Agent 工作留在主阅读栏。
  const technical = message.tone === "warning"
    && !text.includes("下一步：")
    && /Unrestricted host execution|permission_denied|no enforced sandbox/i.test(text);
  const displayed = technical
    ? "这次任务没有执行：本机 Worker 默认禁止不受限访问。请到「设置 → Agent」为绑定的 Worker 明确开启运行权限，或改用一个已允许的 Worker。"
    : text;
  const displayedBody = clone && technical ? escape(displayed) : body;
  const needsAgentSettings = clone && message.tone === "warning"
    && /设置\s*→\s*Agent|Worker|Provider|permission_denied|no enforced sandbox|Unrestricted host execution/i.test(text);
  const actions = needsAgentSettings
    ? `<div class="message-actions"><button class="secondary" type="button" data-open-agent-settings>打开 Agent 设置</button></div>`
    : "";
  // A person message is a request in a task record, so the outline lists it
  // and jumps back to it. Clone messages are results, not chapter titles.
  // 任务记录里的 person 消息是请求，目录列出它并跳回它。clone 消息是结果，不是章节标题。
  const jump = clone ? "" : ` data-jump-id="${escape(message.id || "")}" data-jump-at="${escape(message.occurredAt || "")}"`;
  const copy = `<button class="copy-message-button" type="button" data-copy-message="${escape(message.id || "")}" data-copy-role="${clone ? "clone" : "person"}" aria-label="复制消息">复制</button>`;
  return `<article class="message ${clone ? "clone" : "person"}"${jump}><div class="message-heading"><b>${clone ? "clone-ai" : "你"}</b><time>${time(message.occurredAt)}</time>${copy}</div><div class="message-body">${clone ? `<div class="clone-card${tone}"><div class="clone-text${collapsible ? " collapsible collapsed" : ""}">${displayedBody}</div>${collapsible ? `<button class="clone-expand" type="button" data-expand>展开全部</button>` : ""}${actions}</div>` : `<div class="message-copy">${body}</div>`}</div></article>`;
}
/**
 * A conversation's turn log shows the result and its grounds, not the process.
 *
 * Every new task dispatches its work as Kernel runs, and the sidebar already
 * lists those runs under the conversation. What the owner reads between a
 * request and its answer is the product: the reply, the runs the turn spawned,
 * and a link into the audit.
 * The context the model was given and every tool call's input live in
 * 设置 → 审计与轨迹 → 主 Agent 回合, where they are searchable.
 *
 * 对话的回合日志显示结果与依据，而不是过程。
 *
 * 每个新任务都把工作派发成 Kernel Run，侧栏已经把这些 Run 列在对话之下。所有者在请求与
 * 回答之间读到的是产物：回复、本回合派生的 Run，以及审计入口。模型拿到的上下文与每次
 * 工具调用的输入在 设置 → 审计与轨迹 → 主 Agent 回合，那里可以搜索。
 */
const LOG_STATUS = {
  completed: ["完成", "ok"], failed: ["失败", "bad"], interrupted: ["中断", "warn"], started: ["进行中", "info"], info: ["历史", "mute"],
  cancelled: ["已暂停", "mute"], waiting_approval: ["等待确认", "warn"], waiting_review: ["等待复核", "warn"],
  queued: ["排队中", "info"], planning: ["规划中", "info"], running: ["运行中", "info"], verifying: ["验证中", "info"], created: ["已创建", "mute"],
};
function logStatus(status) { const [label, tone] = LOG_STATUS[status] || [status || "未知", "mute"]; return { label, tone }; }
/** Whether an error message means the owner or caller stopped the turn. 该错误是否表示所有者或调用方停止了回合。 */
function cancellationText(value) {
  return /(?:^|[^a-z])(?:turn|worker|run|agent|execution|operation|request|wait) (?:was|has been) cancell?ed\b|cancell?ed by\s+(?:the\s+)?(?:caller|user|owner)|aborted by\s+(?:the\s+)?(?:caller|user|owner)|stopped by\s+(?:the\s+)?(?:owner|user)|owner stopped (?:this|the) (?:turn|run)|已按你的要求停止|用户.*停止|停止本次回答/i.test(String(value ?? ""));
}
/** Whether a turn entry is an explicit cancellation, not a failure. 该回合条是否明确取消，而不是失败。 */
function cancelledTurn(entry) {
  return entry?.errorCancelled === true || cancellationText(entry?.error) || cancellationText(entry?.errorSummary);
}
function pausedTurnNotice() { return "这次先停在这里。想继续时，直接说“继续”就好。"; }
function logDuration(ms) { return ms === undefined ? "" : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`; }
function logBasisMarkup(entry, conversationId) {
  // The audit owns the process: tool counts and spawned tasks live there, not
  // in the conversation. The thread keeps only the result and a way to open
  // the record.
  // 过程归审计：工具调用与派生任务数量留在审计页，不在对话里。线程只保留结果与打开记录的入口。
  if (!entry.journaled) return "";
  const preview = plainPreview(entry.input || "").slice(0, 24);
  const audit = `<button class="log-basis-open" type="button" data-open-turn-audit="${escape(entry.id)}" data-open-turn-conversation="${escape(conversationId || "")}" aria-label="查看审计：${escape(preview || "本回合")} · ${escape(time(entry.startedAt))}">查看审计 ›</button>`;
  const fork = entry.status === "completed" && String(entry.reply || "").trim().length > 0
    ? `<button class="log-basis-open" type="button" data-fork-turn="${escape(entry.id)}" data-fork-conversation="${escape(conversationId || "")}">从这里分叉</button>`
    : "";
  return `<div class="log-basis"><div class="log-basis-actions">${audit}${fork}</div></div>`;
}
function logElapsed(startedAt) {
  const ms = Date.now() - Date.parse(startedAt);
  if (!Number.isFinite(ms) || ms < 0) return "";
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes} 分 ${seconds % 60} 秒`;
}
function logLiveMarkup(entry) {
  const elapsed = logElapsed(entry.startedAt);
  return `<div class="log-live" aria-live="polite"><span class="log-live-dot" aria-hidden="true"></span><b>正在执行</b>${elapsed ? `<span class="log-live-facts">${escape(`已运行 ${elapsed}`)}</span>` : ""}</div>`;
}
function logResultMarkup(entry) {
  if (cancelledTurn(entry)) {
    const reply = entry.reply && entry.reply.trim().length > 0
      ? `<div class="log-reply">${richText(entry.reply)}</div>`
      : "";
    return `${reply}<p class="log-paused">${escape(pausedTurnNotice())}</p>`;
  }
  if (entry.error) {
    // The raw ledger error is for diagnosis; the owner-facing summary and next
    // step are what the conversation used to show. Keep both, the readable one
    // first.
    // 原始台账错误用于诊断；所有者可读的摘要与下一步才是对话过去显示的内容。两者都保留，
    // 可读的在前。
    const needsAgentSettings = /Unrestricted host execution|permission_denied|no enforced sandbox|设置\s*→\s*Agent|Worker|Provider/i.test(entry.error);
    return `<div class="log-error"><b>错误</b><p>${escape(entry.errorSummary || entry.error)}</p>${entry.errorGuidance ? `<p class="log-error-guidance">下一步：${escape(entry.errorGuidance)}</p>` : ""}${needsAgentSettings ? `<div class="message-actions"><button class="secondary" type="button" data-open-agent-settings>打开 Agent 设置</button></div>` : ""}<details class="log-detail"><summary>原始错误</summary><pre>${escape(entry.error)}</pre></details></div>`;
  }
  if (entry.reply && entry.reply.trim().length > 0) return `<div class="log-reply">${richText(entry.reply)}</div>`;
  if (entry.status === "started") return logLiveMarkup(entry);
  if (entry.kind === "history") return `<span class="log-fact log-fact--muted">旧记录没有保存回复。</span>`;
  return `<span class="log-fact log-fact--muted">本轮没有返回文字。</span>`;
}
function splitTurnAttachments(input) {
  const raw = String(input ?? "");
  const match = raw.match(/(?:^|\n{2})\[attached documents: ([\s\S]+)\]$/);
  if (!match) return { text: raw, attachments: [] };
  const attachments = [];
  let rest = match[1];
  while (rest.length > 0) {
    const entry = rest.match(/^(.*?) \((\d+) characters(?:, truncated)?\)(?:, |$)/);
    if (!entry || entry[1].length === 0) return { text: raw, attachments: [] };
    attachments.push({ name: entry[1], characters: Number(entry[2]), truncated: entry[0].includes("truncated") });
    rest = rest.slice(entry[0].length);
  }
  return { text: raw.slice(0, match.index), attachments };
}
function logQueryMarkup(input, entry) {
  const parsed = splitTurnAttachments(input);
  const typed = parsed.text.trim();
  const text = typed.length > 0 ? typed : parsed.attachments.length > 0 ? "（已发送附件）" : "";
  if (text.length === 0) return "";
  // The request bubble is also the conversation outline's anchor: the outline
  // reads these attributes instead of a second data source that could drift.
  // 请求气泡同时是对话目录的锚点：目录读这些属性，而不是可能漂移的第二份数据源。
  const anchor = entry === undefined
    ? ""
    : ` data-jump-id="${escape(entry.id || "")}" data-jump-at="${escape(entry.startedAt || "")}" data-jump-status="${escape(entry.status || "")}"`;
  const attachments = parsed.attachments.length
    ? `<div class="message-attachments turn-query-attachments" aria-label="随行文档">${parsed.attachments.map((item) => `<div class="message-attachment-doc" title="${escape(item.name)}">${documentIcon}<span><b>${escape(shortName(item.name, 28))}</b><small>${escape(item.characters.toLocaleString())} 字符${item.truncated ? " · 已截断" : ""}</small></span></div>`).join("")}</div>`
    : "";
  // The owner's request is a right-aligned bubble; the twin's answer is the
  // left-hand section below it. Mixing both into one bordered block made the
  // two voices indistinguishable once a reply grew long.
  // 所有者的请求是靠右的气泡，分身的回答是它下面左侧的章节。把两者放进同一个带边框的块里，
  // 一旦回复变长就分不清谁在说话。
  const copy = entry === undefined ? "" : `<button class="copy-message-button turn-query-copy" type="button" data-copy-turn="${escape(entry.id || "")}" data-copy-role="query" aria-label="复制你的请求">复制</button>`;
  return `<article class="turn-query"${anchor} aria-label="你的请求"><div class="turn-query-bubble"><span class="turn-query-who">你</span><div class="turn-query-text">${richText(text)}</div>${attachments}</div>${copy}</article>`;
}
function logEntryMarkup(entry, conversationId) {
  const status = cancelledTurn(entry) ? { label: "已暂停", tone: "mute" } : logStatus(entry.status);
  const duration = logDuration(entry.durationMs);
  const history = entry.kind === "history";
  // The answer names its author. The request is already above it as a bubble,
  // so the head carries only the author, state and time. Everything sits on the
  // left as one byline: a status stranded at the right edge can read as the
  // request's completion, and it belongs beside the author it describes.
  // 回答标明作者。请求已作为气泡在其上方，因此头部只保留作者、状态与时间。它们都在左侧
  // 排成一条署名：孤零零挂在右端的状态会被读成请求的完成态，而状态属于它描述的作者。
  const meta = `<span class="log-entry-meta"><span class="log-badge log-badge--${status.tone}">${escape(status.label)}</span><small>${time(entry.startedAt)}${duration ? ` · ${escape(duration)}` : ""}</small></span>`;
  const copyRole = String(entry.reply || "").trim().length > 0 ? "reply" : entry.error ? "error" : "";
  const copy = copyRole === ""
    ? ""
    : `<button class="copy-message-button" type="button" data-copy-turn="${escape(entry.id || "")}" data-copy-role="${copyRole}" aria-label="${copyRole === "error" ? "复制错误信息" : "复制回复"}">复制</button>`;
  const head = `<div class="log-entry-head"><span class="log-entry-kicker">${history ? "历史记录" : "clone-ai"}</span>${meta}${copy}</div>`;
  // Legacy history entries never entered the journal, so they are honest about
  // it: the reply is still the product, and there is no process to link to.
  // 旧历史条目从未进入 Journal，因此如实说明：回复仍是产物，但没有可链接的过程。
  const body = history
    ? `<div class="log-step"><div class="log-step-body">${logResultMarkup(entry)}</div></div>`
    : `<div class="log-step"><div class="log-step-body">${logResultMarkup(entry)}${logBasisMarkup(entry, conversationId)}</div></div>`;
  return `${logQueryMarkup(entry.input, entry)}<article class="log-entry" data-log-kind="${escape(entry.kind)}" data-log-status="${escape(entry.status)}">${head}<div class="log-entry-body">${body}</div></article>`;
}
function turnLogMarkup(session) {
  const entries = (session.turns || []).map((entry) => ({ at: entry.startedAt, markup: logEntryMarkup(entry, session.id) }));
  if (entries.length === 0) return "";
  entries.sort((left, right) => String(left.at).localeCompare(String(right.at)));
  const omitted = Number(session.turnsOmitted) > 0
    ? `<p class="log-omitted">更早的 ${escape(session.turnsOmitted)} 个回合未在此显示；可在 设置 → 审计与轨迹 → 回合 搜索。</p>`
    : "";
  return `<section class="turn-log" aria-label="云舟运行日志">${omitted}${entries.map((entry) => entry.markup).join("")}</section>`;
}
function sessionHasContent(session) {
  if (!session) return false;
  if (session.kind === "conversation") return (session.turns || []).length > 0;
  return session.messages.length > 0;
}
function displayAgentTitle(agent) {
  if (agent.review) return "结果需要你确认";
  if (agent.status === "completed") return "这一步已完成";
  if (agent.status === "cancelled") return "这一步先停下来了";
  if (agent.status === "failed") return "这一步没有完成";
  return "正在处理";
}
function displayAgentDetail(agent) {
  if (agent.review) return "确认后继续，或拒绝这个结果";
  if (agent.status === "completed") return "已完成";
  if (agent.status === "cancelled") return "直接说“继续”就好";
  if (agent.status === "failed") return "可以重试，或点开查看原因";
  return "正在处理";
}
function disclosureOpen(session, name, fallback = false) { return state.openDisclosures.get(session.id)?.get(name) ?? fallback; }
function planMarkup(session) { if (!session.plan) return ""; const fallback = session.status === "waiting_approval" || !["completed", "failed", "cancelled"].includes(session.status); const open = disclosureOpen(session, "plan", fallback) ? " open" : ""; return `<details class="activity-card plan-card" data-disclosure="plan"${open}><summary class="activity-summary">${icon("spark")}<b>执行计划</b><span>${session.plan.steps.length} 步</span></summary><p class="plan-summary">${escape(session.plan.summary)}</p><div class="plan-steps">${session.plan.steps.map((step, index) => `<div class="plan-step"><span class="plan-step-index">${index + 1}</span><b>${escape(step.title)}</b>${step.agentId ? `<em class="plan-step-worker">由 ${escape(step.agentId)} 执行</em>` : ""}<span>${step.delegated ? "委派执行" : step.risk === "read_only" ? "直接处理" : step.risk === "reversible_write" ? "本地写入" : step.risk === "external_side_effect" ? "外部动作" : step.risk === "irreversible" ? "不可逆" : escape(step.risk)}</span></div>`).join("")}</div></details>`; }
/** A fact-only next step derived from the recorded failure; it never invents a cause. 由已记录失败推导的、只含事实的下一步；绝不编造原因。 */
function agentFixHint(agent) {
  const summary = String(agent.summary || "").toLowerCase();
  if (agent.status === "failed") {
    if (summary.includes("artifact contract")) return "这次没有生成要求的文件。直接说“重试”，或在请求里说明想要的具体文件。";
    if (summary.includes("interrupted") || summary.includes("replay-safety")) return "这次被中断了。直接说“继续”，我会接着处理。";
    return "这次没有完成。直接说“继续”或“重试”，也可以点开查看详情。";
  }
  if (agent.status === "cancelled") return "这次先停在这里。直接说“继续”就好。";
  return "";
}
function agentsMarkup(session) {
  const changes = outcomeCards(session);
  const subagents = Array.isArray(session.subagents) ? session.subagents : [];
  if (!subagents.length) return changes;
  const focusId = state.agentFocus?.runId === session.id ? state.agentFocus.agentId : undefined;
  // Completed work is already visible as the answer and final results. Only
  // rows that need the owner's attention, or an explicit audit focus, stay in
  // the conversation; successful internal steps live in the audit and task
  // record. 已完成的工作已经体现在回复与最终成果里。只有需要用户处理的行，或明确
  // 聚焦审计的行，才留在对话中；成功的内部步骤留在审计与任务记录中。
  const attention = subagents.filter((agent) => (
    agent.review
    || agent.status === "failed"
    || agent.id === focusId
  ));
  if (attention.length === 0) return changes;
  const review = attention.filter((agent) => agent.review).length;
  const failed = attention.filter((agent) => !agent.review && agent.status === "failed").length;
  const fallback = session.status === "waiting_approval" || !["completed", "failed", "cancelled"].includes(session.status);
  const open = disclosureOpen(session, "agents", fallback) || focusId !== undefined ? " open" : "";
  const rows = attention.map((agent) => {
    const status = statusMeta(agent.status);
    const focused = agent.id === focusId ? ' data-agent-focus="true"' : "";
    const body = `<span class="status-dot ${status.dot}"></span><span class="agent-row-text"><strong>${escape(displayAgentTitle(agent))}</strong><small>${escape(displayAgentDetail(agent))}</small></span><span class="agent-status">${escape(agent.review ? "需要复核" : status.label)}</span>`;
    const hint = agent.review ? "" : agentFixHint(agent);
    const reviewBlock = agent.review ? `<div class="agent-review">
      <b>需要你确认</b>
      <p>${escape(agent.review.summary)}</p>
      ${(agent.review.unverifiedCriteria || []).length ? `<ul class="agent-review-criteria">${agent.review.unverifiedCriteria.map((item) => `<li>${escape(item)}</li>`).join("")}</ul>` : ""}
      <p class="agent-review-note">接受会保留当前结果并结束这次任务；拒绝会判为失败。</p>
      <div class="approval-actions"><button class="approve" type="button" data-review="${escape(agent.review.runId)}" data-review-decision="accept">接受结果</button><button class="secondary" type="button" data-review="${escape(agent.review.runId)}" data-review-decision="reject">拒绝结果</button></div>
    </div>` : "";
    const openable = typeof agent.runId === "string" && agent.runId.length > 0 && agent.runId !== session.id;
    const panel = `<div class="agent-detail">
      ${reviewBlock}
      ${hint ? `<p class="agent-detail-hint">${escape(hint)}</p>` : ""}
      ${openable ? `<button class="agent-run-link" type="button" data-open-agent-run="${escape(agent.runId)}" data-agent-id="${escape(agent.id)}" title="查看这次任务的执行详情，只读，不会重跑">查看详情（只读，不会重跑）</button>` : ""}
    </div>`;
    return `<details class="agent-row-details" data-agent-id="${escape(agent.id)}"${focused}${agent.id === focusId ? " open" : ""}><summary class="agent-row">${body}</summary>${panel}</details>`;
  }).join("");
  const heading = review > 0 ? "需要你确认" : failed > 0 ? "需要处理" : "任务详情";
  const facts = [];
  if (review > 0) facts.push(`${review} 项等待确认`);
  if (failed > 0) facts.push(`${failed} 项没有完成`);
  if (facts.length === 0) facts.push("已打开");
  const summary = `<summary class="activity-summary">${icon("spark")}<b>${heading}</b><span> · ${facts.join(" · ")}</span></summary>`;
  return changes + `<details class="activity-card" data-disclosure="agents"${open}>${summary}<div class="agent-list">${rows}</div></details>`;
}
function approvalMarkup(session) {
  const approvals = session?.approvals || [];
  if (!approvals.length) return "";
  // The decision belongs to the task record that owns the run. Stating that the
  // task will not proceed without an answer is the point of the card.
  // 决定属于拥有该 Run 的任务记录。明确说出"不回答就不会继续"，才是这张卡片的意义。
  const heading = approvals.length === 1 ? "需要你确认后才能继续" : `${approvals.length} 项需要你确认`;
  return `<section class="approval-card approval-card-action"><div class="approval-kicker">需要你的决定 · 不会自动继续</div><h2>${escape(heading)}</h2>${approvals.map((approval) => {
    const step = typeof approval.title === "string" && approval.title.length > 0 && approval.title !== session?.title
      ? `<p class="approval-step">步骤：${escape(approval.title)}</p>`
      : "";
    // The owner cannot judge a scope they cannot see. The Kernel's refusal and
    // the AI judge's reason are part of the decision, not the audit page.
    // 所有者无法判断看不见的 Scope。Kernel 的拒绝与 AI 裁判的理由是决定的一部分，
    // 不应只藏在审计页。
    const scopes = (approval.scopes || []).map((scope) =>
      `<li><code>${escape(scope.domain)}:${escape(scope.access)}</code> ${escape(scope.resource)}</li>`).join("");
    const reason = typeof approval.reason === "string" && approval.reason.length > 0
      ? `<p class="approval-reason">${escape(approval.reason)}</p>`
      : "";
    const stepId = typeof approval.stepId === "string" ? ` data-step-id="${escape(approval.stepId)}"` : "";
    return `<div class="approval-item"><b>${escape(session?.title)}</b>${step}<p>${escape(approval.description || "下一步需要你的确认后才能继续。")}</p>${reason}${scopes.length > 0 ? `<ul class="approval-scopes">${scopes}</ul>` : ""}<div class="approval-actions"><button class="approve" type="button" data-approve="${escape(approval.runId)}"${stepId}>确认并继续</button><button class="secondary" type="button" data-reject="${escape(approval.runId)}"${stepId}>拒绝</button></div></div>`;
  }).join("")}</section>`;
}
function reviewMarkup(session) {
  // Reviews are decisions too, and they are decided on the same task record:
  // its criteria, its worker's answer and its own accept/reject pair.
  // 复核也是决定，并在同一个任务记录上完成：它的标准、它的 Worker 回答与它自己的接受/拒绝按钮。
  const reviews = session?.reviews || [];
  if (!reviews.length) {
    if (session?.status !== "waiting_review") return "";
    // A waiting review whose verification record is missing still needs a
    // decision; the buttons work by run id.
    // 等待复核但缺少核验记录时仍需要决定；按钮按 Run id 生效。
    return `<section class="approval-card approval-card-action"><div class="approval-kicker">等待你的复核</div><h2>${escape(session?.title || "结果等待复核")}</h2><p>这个任务已经结束，但还没有可显示的核验记录。</p><div class="approval-actions"><button class="approve" type="button" data-review="${escape(session?.id)}" data-review-decision="accept">接受结果</button><button class="secondary" type="button" data-review="${escape(session.id)}" data-review-decision="reject">拒绝</button></div></section>`;
  }
  const heading = reviews.length === 1 ? "需要你复核结果" : `${reviews.length} 项结果等待复核`;
  return `<section class="approval-card approval-card-action"><div class="approval-kicker">等待你的复核 · 系统不会自行通过</div><h2>${escape(heading)}</h2>${reviews.map((review) => {
    const criteria = (review.verification.unverifiedCriteria || []).map((criterion) => `<li>${escape(criterion)}</li>`).join("");
    const summary = criteria.length === 0 && review.verification.summary ? `<p>${escape(review.verification.summary)}</p>` : "";
    // The decision is about this answer. Without it the card showed only the
    // criteria and the evidence count, and the owner had nothing to review.
    // 决定正是针对这个回答。没有它，卡片只有验收标准与证据计数，所有者没有可复核的内容。
    const result = typeof review.result === "string" && review.result.trim().length > 0
      ? `<div class="review-result"><b>Worker 的结论</b><div>${richText(review.result)}</div></div>`
      : "";
    return `<div class="approval-item"><b>${escape(review.title)}</b>${result}${summary}${criteria ? `<ul>${criteria}</ul>` : ""}<div class="approval-actions"><button class="approve" type="button" data-review="${escape(review.runId)}" data-review-decision="accept">接受结果</button><button class="secondary" type="button" data-review="${escape(review.runId)}" data-review-decision="reject">拒绝</button></div></div>`;
  }).join("")}</section>`;
}

/**
 * The model is blocked on this question. Rendering it as buttons turns a reply
 * the owner must type into one click, and the turn continues with that answer.
 * 模型正阻塞在这个问题上。把问题渲染成按钮，把所有者必须打字的一条回复变成一次点击，
 * 回合带着这个答案继续。
 */
function questionMarkup(session) {
  const questions = state.dashboard?.questions || [];
  if (!session || questions.length === 0) return "";
  const ownConversationId = session.kind === "conversation"
    ? session.id
    : session.conversationId ?? session.parentId ?? "";
  return questions.map((question) => {
    const foreign = ownConversationId.length === 0 || question.conversationId !== ownConversationId;
    const choiceItems = Array.isArray(question.choices) ? question.choices : [];
    const choices = choiceItems.map((choice) => `<button class="question-choice" type="button" data-answer-question="${escape(question.id)}" data-question-choice="${escape(choice.id)}"><b>${escape(choice.label)}</b>${choice.description ? `<span>${escape(choice.description)}</span>` : ""}</button>`).join("");
    const other = question.allowOther
      ? `<button class="question-other-toggle" type="button" data-question-other="${escape(question.id)}">其他答案…</button><div class="question-other" data-question-other-box="${escape(question.id)}" hidden><input type="text" data-question-other-input="${escape(question.id)}" placeholder="输入你的答案" aria-label="输入你的答案"/><button class="secondary" type="button" data-question-other-submit="${escape(question.id)}">发送</button></div>`
      : "";
    const openConversation = foreign && typeof question.conversationId === "string" && question.conversationId.length > 0
      ? `<button class="question-other-toggle" type="button" data-open-conversation="${escape(question.conversationId)}">打开那个对话</button>`
      : "";
    return `<section class="question-card" data-question="${escape(question.id)}"${foreign ? ' data-question-foreign="true"' : ""}><div class="question-kicker">${foreign ? "需要你选择 · 来自其他任务" : "需要你选择 · 回答后继续"}</div><h2>${escape(question.question)}</h2><div class="question-choices" data-count="${choiceItems.length}">${choices}</div>${openConversation}${other}</section>`;
  }).join("");
}

/**
 * Pending decisions that belong to other task records. They are shown in the
 * conversation the owner is already reading, so a notification banner — which
 * macOS dismisses as soon as the app is clicked — is never the only way to find
 * a decision, and no task page has to be opened to answer it.
 * 属于其他任务记录的待决定项。它们显示在所有者在读的对话里，因此只要点击应用就会被 macOS
 * 关掉的通知横幅，永远不会是找到决定的唯一途径，也不必打开任何任务页才能作答。
 */
function globalDecisionOwnRunIds(session, field) {
  const own = new Set();
  for (const item of session?.[field] || []) own.add(item.runId);
  if (typeof session?.id === "string") own.add(session.id);
  return own;
}

function globalApprovalMarkup(session) {
  const own = globalDecisionOwnRunIds(session, "approvals");
  const approvals = (state.dashboard?.approvals || []).filter((approval) => !own.has(approval.runId));
  if (approvals.length === 0) return "";
  const heading = approvals.length === 1 ? "另一个任务在等你确认" : `${approvals.length} 个其他任务在等你确认`;
  return `<section class="approval-card approval-card-action"><div class="approval-kicker">需要你的决定 · 来自其他任务</div><h2>${escape(heading)}</h2>${approvals.map((approval) => {
    const scopes = (approval.scopes || []).map((scope) => `<li><code>${escape(scope.domain)}:${escape(scope.access)}</code> ${escape(scope.resource)}</li>`).join("");
    const reason = typeof approval.reason === "string" && approval.reason.length > 0
      ? `<p class="approval-reason">${escape(approval.reason)}</p>`
      : "";
    const stepId = typeof approval.stepId === "string" ? ` data-step-id="${escape(approval.stepId)}"` : "";
    return `<div class="approval-item"><b>${escape(approval.title)}</b><p>这个任务在等你确认后才能继续。</p>${reason}${scopes.length > 0 ? `<ul class="approval-scopes">${scopes}</ul>` : ""}<div class="approval-actions"><button class="approve" type="button" data-approve="${escape(approval.runId)}"${stepId}>确认并继续</button><button class="secondary" type="button" data-reject="${escape(approval.runId)}"${stepId}>拒绝</button></div></div>`;
  }).join("")}</section>`;
}

function globalReviewMarkup(session) {
  const own = globalDecisionOwnRunIds(session, "reviews");
  const reviews = (state.dashboard?.reviews || []).filter((review) => !own.has(review.runId));
  if (reviews.length === 0) return "";
  const heading = reviews.length === 1 ? "另一个任务有结果等你复核" : `${reviews.length} 个其他任务有结果等你复核`;
  return `<section class="approval-card approval-card-action"><div class="approval-kicker">等待你的复核 · 来自其他任务</div><h2>${escape(heading)}</h2>${reviews.map((review) => {
    const verification = review.verification || {};
    const criteria = (verification.unverifiedCriteria || []).map((criterion) => `<li>${escape(criterion)}</li>`).join("");
    const summary = criteria.length === 0 && verification.summary ? `<p>${escape(verification.summary)}</p>` : "";
    const result = typeof review.result === "string" && review.result.trim().length > 0
      ? `<div class="review-result"><b>Worker 的结论</b><div>${richText(review.result)}</div></div>`
      : "";
    return `<div class="approval-item"><b>${escape(review.title)}</b>${result}${summary}${criteria ? `<ul>${criteria}</ul>` : ""}<div class="approval-actions"><button class="approve" type="button" data-review="${escape(review.runId)}" data-review-decision="accept">接受结果</button><button class="secondary" type="button" data-review="${escape(review.runId)}" data-review-decision="reject">拒绝</button></div></div>`;
  }).join("")}</section>`;
}

/**
 * The record of a finished run: what the system concluded, what the owner
 * decided, and the criteria behind both. It stays on the task record after the
 * decision, which is where the owner goes to ask what happened.
 * 已结束 Run 的记录：系统得出什么、所有者决定了什么，以及两者背后的标准。决定之后它
 * 仍留在任务记录里——所有者正是回到这里查"发生了什么"。
 */
function verificationMarkup(session) {
  const verification = session.verification;
  if (!verification) return "";
  // The owner's decision is what the task record is about, so it is the
  // verdict: the pill shows their choice once they made one, and the system's
  // conclusion moves into the detail line instead of contradicting it.
  // 所有者作出的决定才是任务记录的重点，因此它就是结论：所有者做出决定后，标签显示他们的
  // 选择，而系统结论移到细节行里，不与它矛盾。
  const owner = verification.reviewedBy === "owner";
  const decided = owner ? (verification.passed ? "已接受结果" : "已驳回结果") : undefined;
  const tone = owner ? (verification.passed ? "ok" : "bad") : verification.passed ? "ok" : verification.needsReview ? "warn" : "bad";
  const verdict = decided ?? (verification.passed ? "通过" : verification.needsReview ? "需要你的复核" : "未通过");
  const ownerLine = !owner && verification.needsReview
    ? `<span class="verification-owner is-pending">等待你的决定</span>`
    : "";
  const systemLine = verification.needsReview && owner
    ? `<span class="verification-system">系统结论：自动检查通过，${(verification.unverifiedCriteria || []).length} 项标准需人工判断</span>`
    : "";
  // Records written before the summary stopped repeating the criteria still
  // carry the old long sentence; show the count instead of the wall of text.
  // 在摘要不再重复标准之前写下的记录仍带着旧的长句；显示计数，而不是一堵文字墙。
  const rawSummary = String(verification.summary ?? "");
  const legacySummary = rawSummary.startsWith("Checks passed, but these criteria need owner review")
    ? `自动检查通过；${(verification.unverifiedCriteria || []).length} 项标准需人工判断。`
    : rawSummary;
  const summary = legacySummary;
  // Title and criterion are split so a repeated step title becomes a group
  // heading while the numbers still come from the stored array.
  // 标题与标准拆开显示：重复的步骤标题成为分组标题，编号仍来自存储的数组。
  const criteria = (verification.unverifiedCriteria || []).length
    ? `<ol class="verification-criteria">${verification.unverifiedCriteria.map((criterion) => {
        const separator = criterion.indexOf(": ");
        const title = separator > 0 ? criterion.slice(0, separator) : "";
        const text = separator > 0 ? criterion.slice(separator + 2) : criterion;
        return `<li>${title ? `<b>${escape(title)}</b><span>${escape(text)}</span>` : `<span>${escape(text)}</span>`}</li>`;
      }).join("")}</ol>`
    : "";
  return `<section class="activity-card verification-card" data-verification>
    <div class="verification-head"><b>核验结果</b><span class="status-pill ${tone}">${escape(verdict)}</span>${ownerLine}</div>
    ${summary ? `<p class="verification-summary">${escape(summary)}</p>` : ""}
    ${systemLine}
    ${criteria}
    <p class="verification-foot">检查了 ${verification.checkedEvidenceIds?.length ?? 0} 条证据${verification.createdAt ? ` · ${time(verification.createdAt)}` : ""}</p>
  </section>`;
}

/**
 * What the run produced: artifact rows first (the deliverable), then the
 * observations behind them. A count alone told the owner "9 条证据" and nothing
 * about what they were.
 * Run 产出了什么：先是产物行（交付物），再是支撑它们的观察记录。只给计数只会告诉所有者
 * "9 条证据"，却说不出它们是什么。
 */
function evidenceMarkup(session) {
  const evidence = Array.isArray(session.evidence) ? session.evidence : [];
  const count = session.evidenceCount ?? evidence.length;
  if (!count) return "";
  if (!evidence.length) return `<div class="evidence">${icon("check")}已记录 ${count} 条可验证证据</div>`;
  const artifacts = evidence.filter((item) => item.kind === "artifact");
  const rest = evidence.filter((item) => item.kind !== "artifact");
  const row = (item) => `<li class="evidence-row"><span class="evidence-kind">${escape(EVIDENCE_KIND[item.kind] ?? item.kind)}</span><code>${escape(item.locator ?? "")}</code><span>${escape((item.summary ?? "").slice(0, 160))}</span></li>`;
  const list = (items, limit) => items.slice(0, limit).map(row).join("") + (items.length > limit ? `<li class="evidence-more">另有 ${items.length - limit} 条</li>` : "");
  return `<details class="activity-card" data-disclosure="evidence" open>
    <summary class="activity-summary">${icon("check")}<b>证据与产物</b><span>${artifacts.length} 个产物 · ${rest.length} 条观察</span></summary>
    ${artifacts.length ? `<h2 class="activity-subheading">产物</h2><ul class="evidence-list">${list(artifacts, 60)}</ul>` : ""}
    ${rest.length ? `<h2 class="activity-subheading">证据</h2><ul class="evidence-list">${list(rest, 60)}</ul>` : ""}
    <p class="au-note">共 ${count} 条，来自 Journal 的 evidence.recorded。</p>
  </details>`;
}
function recalledMemoryMarkup(session) { const memories = session.recalledMemories || []; if (!memories.length) return ""; return `<details class="activity-card" data-disclosure="memory"><summary class="activity-summary">${icon("spark")}<b>本次任务使用的 Memory</b><span>${memories.length} 条</span></summary><div class="agent-list">${memories.map((memory) => `<div class="agent-row"><div><strong>${escape(memory.summary)}</strong><small>匹配：${escape((memory.matchedTerms || []).join("、") || "相关上下文")} · ${Math.round((memory.score || 0) * 100)}%</small></div></div>`).join("")}</div></details>`; }
function parentTitleOf(session) {
  const parentId = session.parentId ?? session.conversationId;
  if (typeof parentId !== "string" || parentId.length === 0) return "";
  const parent = (state.dashboard?.sessions || []).find((item) => item.id === parentId);
  return parent ? shortName(plainPreview(parent.title), 32) : "";
}
function setTopbar(session) {
  let kind, title, statusText, statusClass, statusHidden;
  let editable = false;
  if (!session) {
    kind = t("session-kind-new");
    title = t("new-conversation");
    statusText = t("ready");
    statusClass = "status-pill";
    statusHidden = false;
  } else {
    const status = statusMeta(session.status);
    editable = session.kind === "conversation";
    if (session.kind === "conversation") {
      kind = t("session-kind-conversation");
    } else {
      // A task record is one level below its conversation. The breadcrumb names
      // that level; a run with no conversation names the 定时/自动 group.
      // 任务记录比它的对话低一层。面包屑点出这一层；没有对话的 Run 点出"定时/自动"。
      kind = `${parentTitleOf(session) || t("session-group-auto")} → ${t("session-kind-task")}`;
    }
    title = plainPreview(session.title) || (session.kind === "conversation" ? "附件对话" : "未命名任务");
    statusText = session.kind === "conversation" && session.status === "completed" ? "已保存" : status.label;
    statusClass = `status-pill ${status.className}`;
    statusHidden = session.status === "completed";
  }
  // renderSession runs after every 3-second session fetch; writing identical
  // text into these header nodes each time is a needless DOM mutation.
  // renderSession 在每次 3 秒会话拉取后运行；每次把这些相同文本写进头部节点是多余的 DOM 变更。
  const signature = JSON.stringify([kind, title, statusText, statusClass, statusHidden, editable, state.locale]);
  if (state.signatures.topbar === signature) return;
  state.signatures.topbar = signature;
  $("session-kind").textContent = kind;
  $("session-title").textContent = title;
  const titleButton = $("session-title-button");
  if (titleButton) {
    titleButton.disabled = !editable;
    titleButton.classList.toggle("is-editable", editable);
    titleButton.setAttribute("aria-label", editable ? t("session-rename") : title);
    if (editable) titleButton.setAttribute("title", t("session-rename-hint"));
    else titleButton.removeAttribute("title");
  }
  const titleInput = $("session-title-input");
  if (titleInput) titleInput.setAttribute("aria-label", t("session-title-label"));
  const subtitle = $("session-subtitle");
  if (subtitle) {
    subtitle.textContent = "";
    subtitle.hidden = true;
  }
  const statusPill = $("session-status");
  if (statusPill) {
    statusPill.textContent = statusText;
    statusPill.className = statusClass;
    statusPill.hidden = statusHidden;
  }
}
function traceMarkup(session) {
  const trace = session.trace || session.activity || [];
  if (!trace.length) return "";
  // The record is what the owner opens the task to read, finished or not, so
  // the trace starts open; the scroll container bounds a long one. A collapse
  // the owner made is remembered per session and still wins.
  // 无论是否已结束，记录都是所有者打开任务要读的东西，因此轨迹默认展开；长轨迹由滚动容器
  // 约束。所有者自己做过的折叠仍按会话记忆生效。
  const open = disclosureOpen(session, "trace", true) ? " open" : "";
  return `<details class="activity-card" data-disclosure="trace"${open}><summary class="activity-summary">${icon("check")}<b>本地执行轨迹</b><span>${trace.length} 条</span></summary><div class="trace" data-scroll-region="trace">${trace.map((item, index) => `<div class="trace-row"><b><span class="trace-sequence">#${item.sequence ?? index + 1}</span>${escape(item.label)}</b><p>${time(item.occurredAt)} · ${escape(item.detail)}</p></div>`).join("")}</div></details>`;
}
const SCROLL_BOTTOM_THRESHOLD = 28;
function rememberCurrentScroll() {
  if (!state.selectedId) return;
  const viewport = $("conversation");
  const maxTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
  state.scrollPositions.set(state.selectedId, {
    top: viewport.scrollTop,
    anchor: maxTop - viewport.scrollTop <= SCROLL_BOTTOM_THRESHOLD ? "bottom" : "offset",
  });
}
/**
 * Re-applies the saved bottom anchor after a width or height reflow: Workbench
 * toggle, sidebar drag, window resize, composer growth. A deliberate scroll-up
 * keeps its offset anchor and is never pulled back down.
 * 宽度或高度重排（开关工作台、拖动侧栏、缩放窗口、输入区增高）后重新应用保存的贴底
 * 锚点；主动上滚保留 offset 锚点，绝不拉回底部。
 */
function keepConversationBottomOnResize(viewport = $("conversation")) {
  if (!viewport || !state.selectedId) return;
  const maxTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
  const saved = state.scrollPositions.get(state.selectedId);
  const atBottom = maxTop - viewport.scrollTop <= SCROLL_BOTTOM_THRESHOLD;
  if (saved?.anchor === "bottom" || atBottom) {
    if (Math.abs(maxTop - viewport.scrollTop) > 0.5) viewport.scrollTop = maxTop;
    state.scrollPositions.set(state.selectedId, { top: maxTop, anchor: "bottom" });
  }
  updateScrollBottom();
}
function rememberDisclosureScrolls() {
  if (!state.selectedId) return;
  const positions = state.disclosureScrollPositions.get(state.selectedId) || new Map();
  document.querySelectorAll("#conversation-inner [data-scroll-region]").forEach((region) => {
    positions.set(region.dataset.scrollRegion, region.scrollTop);
  });
  state.disclosureScrollPositions.set(state.selectedId, positions);
}
function rememberDisclosureScroll(event) {
  const region = event.target;
  if (!(region instanceof HTMLElement) || !region.dataset.scrollRegion || !state.selectedId) return;
  const positions = state.disclosureScrollPositions.get(state.selectedId) || new Map();
  positions.set(region.dataset.scrollRegion, region.scrollTop);
  state.disclosureScrollPositions.set(state.selectedId, positions);
}
function rememberDisclosure(event) {
  const details = event.target;
  if (!(details instanceof HTMLDetailsElement) || !details.dataset.disclosure || !state.selectedId) return;
  const disclosures = state.openDisclosures.get(state.selectedId) || new Map();
  disclosures.set(details.dataset.disclosure, details.open);
  state.openDisclosures.set(state.selectedId, disclosures);
}
function restoreSessionScroll(id, { scrollToBottom = false } = {}) {
  const saved = scrollToBottom ? { top: 0, anchor: "bottom" } : state.scrollPositions.get(id) || { top: 0, anchor: "bottom" };
  requestAnimationFrame(() => {
    if (state.selectedId !== id) return;
    const viewport = $("conversation");
    const maxTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    const top = saved.anchor === "bottom" ? maxTop : Math.min(saved.top, maxTop);
    viewport.scrollTop = top;
    state.scrollPositions.set(id, { top, anchor: saved.anchor });
  });
}
function restoreDisclosureScrolls(id) {
  const positions = state.disclosureScrollPositions.get(id);
  if (!positions) return;
  requestAnimationFrame(() => {
    if (state.selectedId !== id) return;
    document.querySelectorAll("#conversation-inner [data-scroll-region]").forEach((region) => {
      const top = positions.get(region.dataset.scrollRegion);
      if (top !== undefined) region.scrollTop = Math.min(top, Math.max(0, region.scrollHeight - region.clientHeight));
    });
  });
}
/**
 * Brings the asked-for subagent row into view after its record renders. The
 * focus is one-shot: a later refresh of the same record must not keep scrolling
 * the owner back to a row they may have scrolled away from.
 * 在记录渲染后把被要求查看的子 Agent 行带入视野。焦点是一次性的：之后同一记录的刷新
 * 不得把所有者再次滚回他们可能已经滚开的那一行。
 */
function revealAgentFocus(id) {
  const focus = state.agentFocus;
  if (!focus || focus.runId !== id) return;
  state.agentFocus = null;
  requestAnimationFrame(() => {
    if (state.selectedId !== id) return;
    const row = document.querySelector("#conversation-inner [data-agent-focus]");
    if (!row) return;
    row.scrollIntoView({ block: "center" });
    row.classList.add("is-revealed");
  });
}
function decisionDock(session) {
  // A waiting decision belongs at the top of the pane and stays there while the
  // owner scrolls: at the bottom of a long log it was easy to miss, and the
  // auto-scroll could leave it off-screen.
  // 等待中的决定属于面板顶部，并在滚动时留在那里：放在长日志底部容易被错过，
  // 自动滚动也可能把它留在视口之外。
  if (!session) return "";
  const cards = `${questionMarkup(session)}${approvalMarkup(session)}${globalApprovalMarkup(session)}${reviewMarkup(session)}${globalReviewMarkup(session)}`;
  return cards.length === 0 ? "" : `<div class="decision-dock">${cards}</div>`;
}
function renderDecisionDock(session) {
  const content = $("conversation-inner");
  if (!content) return;
  const markup = decisionDock(session ?? null);
  const existing = content.querySelector(".decision-dock");
  if (markup.length === 0) {
    existing?.remove();
    return;
  }
  const holder = document.createElement("div");
  holder.innerHTML = markup;
  const next = holder.firstElementChild;
  if (!next) return;
  if (existing) existing.replaceWith(next);
  else content.prepend(next);
}
function dispatchSourceMarkup(session) {
  // A task record names the conversation it belongs to. The label shows the
  // parent's title (or a short id when the parent row is not in the payload),
  // and the button opens that conversation.
  // 任务记录标出它所属的对话。标签显示父对话标题（父行不在载荷里时显示短 id），按钮打开该对话。
  if (session.kind === "conversation") return "";
  const parentId = session.parentId ?? session.conversationId ?? session.dispatchedBy;
  if (typeof parentId !== "string" || parentId.length === 0) return "";
  const sessions = typeof state === "undefined" ? [] : (state.dashboard?.sessions || []);
  const parent = sessions.find((item) => item.id === parentId);
  const label = parent?.title
      ? `来自对话「${shortName(plainPreview(parent.title), 24)}」`
      : `来自对话 ${parentId.replace(/^conversation-/, "").slice(0, 12)}…`;
  return `<div class="dispatch-source"><span>所属对话</span><button type="button" class="dispatch-source-open" data-open-conversation="${escape(parentId)}" title="${escape(parentId)}">${escape(label)}</button></div>`;
}
/**
 * The conversation's outline reads the request anchors the renderer already
 * emitted — the request bubble in a turn log, the person message in a task
 * record — so the list cannot drift from what is on screen.
 * 对话目录读取渲染器已经写出的请求锚点——回合日志里的请求气泡、任务记录里的 person
 * 消息——列表因此不会与屏幕上的内容漂移。
 */
function conversationOutlineEntries(targets) {
  return targets.map((target, index) => {
    const body = typeof target.querySelector === "function" ? target.querySelector(".turn-query-text, .message-copy") : null;
    const text = plainPreview((body ?? target).textContent || "");
    return {
      index,
      label: text.length > 0 ? (text.length > 96 ? `${text.slice(0, 96)}…` : text) : t("outline-turn").replace("{index}", String(index + 1)),
      at: target.dataset?.jumpAt || "",
      status: target.dataset?.jumpStatus || "",
    };
  });
}
function renderConversationOutline() {
  // Sandboxes that render a session without a DOM simply have no outline.
  // 没有 DOM 的沙箱渲染会话时，自然没有目录。
  if (typeof document.querySelectorAll !== "function") return;
  const targets = [...document.querySelectorAll("#conversation-inner [data-jump-id]")];
  state.outlineTargets = targets;
  const available = targets.length >= 2;
  if (!available) state.outlineOpen = false;
  const toggle = $("conversation-outline-toggle");
  if (toggle === null) return;
  toggle.hidden = !available;
  toggle.setAttribute("aria-expanded", String(state.outlineOpen));
  $("conversation-outline").hidden = !state.outlineOpen;
  $("conversation-outline-count").textContent = available ? t("outline-count").replace("{count}", String(targets.length)) : "";
  $("conversation-outline-list").innerHTML = conversationOutlineEntries(targets).map((entry) => {
    const tone = entry.status === "" ? "" : logStatus(entry.status).tone;
    return `<li><button class="conversation-outline-row" type="button" data-outline-index="${entry.index}"><span class="conversation-outline-dot${tone === "" ? "" : ` ${escape(tone)}`}" aria-hidden="true"></span><span class="conversation-outline-label">${escape(entry.label)}</span><time>${entry.at === "" ? "" : escape(time(entry.at))}</time></button></li>`;
  }).join("");
  if (state.outlineOpen) markConversationOutlineCurrent();
}
function markConversationOutlineCurrent() {
  const viewport = $("conversation");
  if (viewport === null) return;
  // A request counts as current once its top passes the reading line, so the
  // marked row is always the one whose answer fills the screen.
  // 一次请求的顶部越过阅读线后就算当前，被标记的行因此总是回答占满屏幕的那一次。
  const line = viewport.getBoundingClientRect().top + 56;
  let current = -1;
  state.outlineTargets.forEach((target, index) => {
    if (target.getBoundingClientRect().top <= line) current = index;
  });
  document.querySelectorAll("#conversation-outline-list [data-outline-index]").forEach((row) => {
    row.setAttribute("aria-current", row.dataset.outlineIndex === String(current) ? "true" : "false");
  });
}
function setConversationOutline(open) {
  const panel = $("conversation-outline");
  const toggle = $("conversation-outline-toggle");
  if (panel === null || toggle === null) return;
  const next = open && state.outlineTargets.length >= 2;
  const closing = state.outlineOpen && !next;
  state.outlineOpen = next;
  panel.hidden = !next;
  toggle.setAttribute("aria-expanded", String(next));
  if (!next) {
    if (closing && panel.contains(document.activeElement)) toggle.focus();
    return;
  }
  markConversationOutlineCurrent();
  const rows = [...$("conversation-outline-list").querySelectorAll("[data-outline-index]")];
  const target = rows.find((row) => row.getAttribute("aria-current") === "true") ?? rows[rows.length - 1];
  target?.focus();
}
function jumpToConversationTarget(index) {
  const target = state.outlineTargets[index];
  if (target === undefined) return;
  const viewport = $("conversation");
  const offset = target.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
  setConversationOutline(false);
  viewport.scrollTo({ top: Math.max(0, viewport.scrollTop + offset - 12), behavior: "smooth" });
  target.classList.add("is-jump-target");
  window.setTimeout(() => target.classList.remove("is-jump-target"), 1600);
}
function scheduleConversationOutlineCurrent() {
  if (state.outlineFrame !== 0) return;
  state.outlineFrame = requestAnimationFrame(() => {
    state.outlineFrame = 0;
    if (state.outlineOpen) markConversationOutlineCurrent();
  });
}
function conversationTailMarkup(session, conversation) {
  if (conversation) return outcomeCards(session);
  return `${recalledMemoryMarkup(session)}${planMarkup(session)}${agentsMarkup(session)}${evidenceMarkup(session)}${verificationMarkup(session)}${traceMarkup(session)}`;
}
function renderSession(session) {
  state.currentSession = session;
  setTopbar(session);
  const liveView = typeof liveViewForSession === "function" ? liveViewForSession(session) : null;
  const mountedLive = typeof mountedLiveView === "function" ? mountedLiveView() : null;
  if (liveView && mountedLive === liveView) {
    if (typeof renderDecisionDock === "function") renderDecisionDock(session);
    document.body.classList.remove("empty-conversation");
    return;
  }
  if (mountedLive) {
    if (typeof captureMountedLiveView === "function") captureMountedLiveView();
    state.signatures.conversation = null;
  }
  if (liveView && typeof restoreLiveViewSession === "function" && restoreLiveViewSession(liveView, session)) {
    document.body.classList.remove("empty-conversation");
    if (typeof renderConversationOutline === "function") renderConversationOutline();
    requestAnimationFrame(updateScrollBottom);
    return;
  }
  document.body.classList.toggle("empty-conversation", !session || !sessionHasContent(session));
  const globalDecisions = JSON.stringify([(state.dashboard?.approvals || []).map((approval) => [approval.runId, approval.title, approval.reason, (approval.scopes || []).length]), (state.dashboard?.reviews || []).map((review) => [review.runId, review.title, review.result, review.verification?.summary, (review.verification?.unverifiedCriteria || []).length]), (state.dashboard?.questions || []).map((question) => [question.id, question.question, (question.choices || []).length])]);
  const signature = session ? JSON.stringify([session, globalDecisions]) : JSON.stringify(["welcome", globalDecisions]);
  if (state.signatures.conversation === signature) return;
  state.signatures.conversation = signature;
  const content = $("conversation-inner");
  if (!session) {
    content.innerHTML = `${decisionDock(null)}${welcomeMarkup()}`;
    if (typeof renderWelcomeStarters === "function") renderWelcomeStarters();
    $("conversation").scrollTop = 0;
    renderConversationOutline();
    return;
  }
  const conversation = session.kind === "conversation";
  const conversationLog = conversation ? turnLogMarkup(session) : "";
  const showWelcome = conversation && conversationLog.length === 0;
  content.innerHTML = showWelcome ? `${decisionDock(session)}${welcomeMarkup()}` : `<div class="day-divider">${day(session.updatedAt)}</div>${dispatchSourceMarkup(session)}${decisionDock(session)}${conversation ? conversationLog : session.messages.filter((message) => String(message.text ?? "").trim()).map(messageMarkup).join("")}${conversationTailMarkup(session, conversation)}`;
  if (showWelcome && typeof renderWelcomeStarters === "function") renderWelcomeStarters();
  if (typeof hydrateOutcomePreviews === "function") void hydrateOutcomePreviews(session);
  restoreDisclosureScrolls(session.id);
  revealAgentFocus(session.id);
  renderConversationOutline();
  requestAnimationFrame(updateScrollBottom);
}
async function selectSession(id, { quiet = false, scrollToBottom = false, epoch = state.sessionEpoch } = {}) {
  if (state.sessionTitleEditor && state.sessionTitleEditor.id !== id) void finishSessionTitleEdit(false);
  if (!quiet) setSessionUnread(id, false, { announceChange: false });
  if (voiceInput.state !== "idle" && state.selectedId !== id) cancelVoiceInput({ restore: false });
  const currentLive = typeof mountedLiveView === "function" ? mountedLiveView() : null;
  if (state.selectedId === id && currentLive) {
    if (!quiet) {
      epoch = ++state.sessionEpoch;
      closeComposerChoice({ focus: false });
      notifyDesktopNavigation("conversation");
    }
    syncComposer();
    renderSessions(state.dashboard?.sessions || []);
    return;
  }
  if (!quiet) { epoch = ++state.sessionEpoch; closeComposerChoice({ focus: false }); }
  if (state.selectedId !== id && typeof captureMountedLiveView === "function") captureMountedLiveView();
  setConversationOutline(false);
  state.composingNew = false;
  state.newConversationId = null;
  if (!quiet) notifyDesktopNavigation("conversation");
  if (state.selectedId !== id) {
    if (state.selectedId) state.drafts.set(state.selectedId, $("query").value);
    // Switching away from an unsent new request stages its text in memory only.
    // 从尚未发送的新请求切走时，只在内存中暂存它的文字。
    else state.drafts.set("__new-request__", $("query").value);
    $("query").value = state.drafts.get(id) || "";
    resizeComposer();
    rememberCurrentScroll();
    rememberDisclosureScrolls();
    state.contextLedger = null;
    state.contextLedgerConversation = "";
    closeContextPopover({ focus: false });
    renderContextTrigger();
  }
  state.selectedId = id;
  localStorage.setItem("clone-ai:selected-session", id);
  syncComposer();
  renderSessions(state.dashboard?.sessions || []);
  try {
    const session = await api(`/api/sessions/${encodeURIComponent(id)}`);
    if (epoch !== state.sessionEpoch) return;
    renderSession(session);
    void hydrateTurnChoice(activeConversationId());
    void loadContextLedger();
    restoreSessionScroll(id, { scrollToBottom });
  } catch (error) {
    if (epoch !== state.sessionEpoch) return;
    if (!quiet) announce(error.message, true);
    state.selectedId = null;
    localStorage.removeItem("clone-ai:selected-session");
    renderSession(null);
    renderContextTrigger();
  }
}
function liveViewIsActive(liveView) {
  if (!liveView) return false;
  if (liveView.conversationId) {
    return Boolean(state.streams && typeof state.streams.has === "function" && state.streams.has(liveView.conversationId));
  }
  return state.routing === true;
}
function liveViewForSession(session) {
  if (!state.liveViews || typeof state.liveViews.values !== "function" || state.liveViews.size === 0) return null;
  const sessionId = session?.id ?? null;
  for (const liveView of state.liveViews.values()) {
    if (!liveViewIsActive(liveView)) continue;
    if (sessionId === null) {
      if (!state.composingNew || liveView.viewId !== null) continue;
      if (liveView.conversationId && state.newConversationId !== liveView.conversationId) continue;
      return liveView;
    }
    if (liveView.viewId === sessionId) return liveView;
    if (sessionId !== null && liveView.conversationId === sessionId) return liveView;
  }
  return null;
}
function mountedLiveView() {
  if (!state.liveViews || typeof state.liveViews.values !== "function" || state.liveViews.size === 0) return null;
  const content = $("conversation-inner");
  if (!content || typeof content.contains !== "function") return null;
  for (const liveView of state.liveViews.values()) {
    const nodes = Array.isArray(liveView?.nodes) ? liveView.nodes : [];
    if (nodes.length > 0 && nodes.every((node) => node && content.contains(node))) return liveView;
  }
  return null;
}
function captureMountedLiveView() {
  const liveView = mountedLiveView();
  if (!liveView) return null;
  const content = $("conversation-inner");
  if (content) liveView.snapshot = Array.from(content.childNodes);
  return liveView;
}
function restoreLiveViewSession(liveView, session) {
  const content = $("conversation-inner");
  if (!content || !liveView) return false;
  const snapshot = Array.isArray(liveView.snapshot) ? liveView.snapshot.filter(Boolean) : [];
  if (snapshot.length > 0 && typeof content.replaceChildren === "function") {
    content.replaceChildren(...snapshot);
    liveView.snapshot = null;
  } else {
    const nodes = Array.isArray(liveView.nodes) ? liveView.nodes.filter(Boolean) : [];
    if (nodes.length === 0) return false;
    for (const node of nodes) content.appendChild(node);
  }
  if (typeof renderDecisionDock === "function") renderDecisionDock(session ?? null);
  state.signatures.conversation = null;
  return true;
}
function unregisterLiveView(liveView) {
  if (!liveView || !state.liveViews || typeof state.liveViews.entries !== "function") return;
  for (const [key, candidate] of [...state.liveViews.entries()]) {
    if (candidate === liveView) state.liveViews.delete(key);
  }
}
function computerUseLabel(tool) {
  const action = String(tool).replace(/^computer-use\./, "");
  return t(`skydive-${action.replaceAll("_", "-")}`) || t("skydive-activity");
}
async function stopComputerUseItem(item) {
  const activeItem = item || state.hudActiveItem || {};
  if (activeItem.runId) await api(`/api/runs/${encodeURIComponent(activeItem.runId)}/cancel`, { method: "POST" });
  const targetConversation = activeItem.conversationId || (activeItem.conversationId === "" ? MAIN_CONVERSATION_ID : null) || state.selectedId || MAIN_CONVERSATION_ID;
  await api("/api/main-agent/stop", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ conversationId: targetConversation }),
  });
  state.hudActiveItem = null;
}
function renderComputerUseHudItems(items) {
  const active = items.slice().sort((left, right) => String(right.currentToolAt || "").localeCompare(String(left.currentToolAt || "")));
  const entry = active[0] || null;
  if (entry) state.hudActiveItem = entry;
  else state.hudActiveItem = null;
  const hud = $("computer-use-hud");
  if (!hud) return;
  if (!entry) {
    if (hud.hidden && hud.innerHTML === "") return;
    hud.hidden = true;
    hud.innerHTML = "";
    state.signatures.computerUseHud = "";
    return;
  }
  const signature = `${entry.kind}|${entry.conversationId || entry.runId}|${entry.currentTool}|${entry.currentToolAt || ""}`;
  if (state.signatures.computerUseHud === signature) return;
  state.signatures.computerUseHud = signature;
  const detail = t("skydive-active").replace("{action}", computerUseLabel(entry.currentTool));
  hud.innerHTML = `<span class="skydive-pulse" aria-hidden="true"></span><div class="skydive-copy"><span class="skydive-kicker">${escape(t("skydive-title"))}</span><strong>${escape(entry.title)}</strong><small>${escape(detail)} · ${escape(t("skydive-takeover"))}</small></div><button class="secondary skydive-stop" type="button" data-hud-stop="1" data-cancel-run="${entry.runId ? escape(entry.runId) : ""}">${escape(t("skydive-stop"))}</button>`;
  hud.hidden = false;
}
function renderComputerUseHud() {
  const runs = (state.dashboard?.active || [])
    .filter((run) => String(run.currentTool || "").startsWith("computer-use."))
    .map((run) => ({ ...run, kind: "run", runId: run.runId || run.id, title: run.title || "Worker desktop step" }));
  renderComputerUseHudItems(runs);
}
// Poll the lightweight desktop-activity endpoint on its own timer so the HUD stays
// live while the Main Agent is streaming — the full dashboard refresh pauses then.
// 用独立定时器轮询轻量桌面活动接口，保证主 Agent 流式回复（暂停全量刷新）期间 HUD 依然实时更新。
let computerUseHudTimer = null;
function startComputerUseHudPolling() {
  if (computerUseHudTimer !== null) return;
  const tick = async () => {
    try {
      if (typeof document !== "undefined" && document.hidden) return;
      const payload = await api("/api/computer-use/active");
      const turnItems = (payload.items || []).map((item) => ({
        ...item,
        runId: item.runId || null,
        kind: item.kind || "turn",
      }));
      // Merge kernel runs from the last dashboard snapshot when fresh so both show.
      const kernelItems = (state.dashboard?.active || [])
        .filter((run) => String(run.currentTool || "").startsWith("computer-use."))
        .map((run) => ({ ...run, kind: "run", runId: run.runId || run.id, title: run.title || "Worker desktop step" }));
      const combined = [...turnItems, ...kernelItems];
      renderComputerUseHudItems(combined);
    } catch {
      // Polling is best-effort; never break the desktop UI over a missed tick.
    }
  };
  computerUseHudTimer = window.setInterval(tick, 800);
  setTimeout(tick, 600);
}

function streamingConversationId() {
  const streams = state.streams && typeof state.streams.has === "function" ? state.streams : null;
  if (state.selectedId && streams?.has(state.selectedId)) return state.selectedId;
  if (!state.selectedId && state.newConversationId && streams?.has(state.newConversationId)) return state.newConversationId;
  if (state.selectedId && streams) {
    const selected = (state.dashboard?.sessions || []).find((session) => session.id === state.selectedId);
    const parentId = selected && selected.kind !== "conversation"
      ? selected.conversationId ?? selected.parentId
      : undefined;
    if (parentId && streams.has(parentId)) return parentId;
    if (state.liveViews && typeof state.liveViews.values === "function") {
      for (const liveView of state.liveViews.values()) {
        if (liveView?.viewId === state.selectedId && liveView.conversationId && streams.has(liveView.conversationId)) {
          return liveView.conversationId;
        }
      }
    }
  }
  return null;
}

async function refreshSidebarOnly(epoch = state.sessionEpoch) {
  if (state.refreshing) return;
  state.refreshing = true;
  try {
    // While a turn streams, the live card owns only the conversation view.
    // Every other surface — sidebar, schedules, settings, memory, decisions,
    // context, opportunities, mobile status) still needs the same three-second
    // refresh it gets when idle; only selectSession/renderSession are skipped.
    // 回合流式输出时，实时卡片只拥有对话视图。侧栏、定时、设置、记忆、决定、上下文、
    // 机会与移动端状态仍需要和空闲时一样的 3 秒刷新；只跳过 selectSession/renderSession。
    const [dashboard, schedules, settings, candidates, situation, config, library, context, opportunities, mobile] = await Promise.all([api("/api/dashboard"), api("/api/schedules"), api("/api/settings"), api("/api/memory/candidates"), api("/api/situation"), api("/api/config"), api("/api/memory/governed"), api("/api/context"), api("/api/opportunities"), api("/api/mobile/whatsapp")]);
    if (epoch !== state.sessionEpoch) return;
    state.dashboard = dashboard;
    const servedChoices = {};
    for (const session of dashboard.sessions || []) {
      const choiceId = session.kind === "conversation" ? session.id : (session.conversationId || session.parentId);
      if (choiceId && session.turnChoice) servedChoices[choiceId] = session.turnChoice;
    }
    state.turnChoices = servedChoices;
    applyChrome(config.ui?.locale || config.config?.locale || "zh-CN", config.ui?.strings);
    renderComputerUseHud();
    renderSchedules(schedules.schedules || [], schedules.occurrences || [], schedules.reportDeliveries || [], schedules.reportError === true);
    renderSettings(settings);
    renderAudit(dashboard.sessions || []);
    renderLibrary(library);
    renderOpportunities(opportunities.opportunities || []);
    renderContext(context);
    renderMemoryCandidates(candidates.candidates || []);
    renderSituation(situation, config);
    renderWhatsApp(mobile.status);
    if (!state.modelOptionsLoaded && !state.modelOptionsLoading) void loadModelOptions();
    if (!state.gateways?.length && !state.gatewayLoading) void refreshGateways();
    renderSessions(dashboard.sessions || []);
    if (typeof renderDecisionDock === "function") {
      renderDecisionDock(state.selectedId ? state.currentSession ?? null : null);
    }
  } catch {
    // A background list refresh must never break the answer that is streaming.
    // 后台列表刷新失败不得打断正在流式输出的回答。
  } finally {
    state.refreshing = false;
    const pending = state.refreshPending;
    state.refreshPending = null;
    if (pending?.kind === "full") void refresh(pending.options || {});
  }
}

async function refresh({ preserveScroll = true, scrollToBottom = false } = {}) {
  if (state.routing) {
    await refreshSidebarOnly(state.sessionEpoch);
    return;
  }
  if (streamingConversationId() !== null) {
    await refreshSidebarOnly(state.sessionEpoch);
    return;
  }
  // A selection is being read; its chips and the next paint matter more than a
  // background dashboard refresh. The five-second bound keeps a stuck file from
  // stopping every future refresh.
  // 正在读取选中的文件；chip 与下一次绘制比后台 Dashboard 刷新更重要。五秒上限
  // 避免一个卡住的文件让之后的刷新全部停止。
  if (state.attachmentsPreparing > 0 && performance.now() - state.attachmentsPreparingSince < 5000) return;
  // A slow tick must not overlap the next one: two refresh chains duplicate
  // twelve requests and their renders on the same main thread.
  // 慢的一次刷新不能与下一次重叠：两条刷新链会在同一主线程上重复十二个请求及其渲染。
  if (state.refreshing) {
    state.refreshPending = { kind: "full", options: { preserveScroll, scrollToBottom } };
    return;
  }
  state.refreshing = true;
  const epoch = state.sessionEpoch;
  if (preserveScroll) { rememberCurrentScroll(); rememberDisclosureScrolls(); }
  try {
    const [dashboard, schedules, settings, candidates, situation, config, library, context, opportunities, mobile] = await Promise.all([api("/api/dashboard"), api("/api/schedules"), api("/api/settings"), api("/api/memory/candidates"), api("/api/situation"), api("/api/config"), api("/api/memory/governed"), api("/api/context"), api("/api/opportunities"), api("/api/mobile/whatsapp")]);
    if (epoch !== state.sessionEpoch) return;
    if (state.routing || streamingConversationId() !== null) return;
    state.dashboard = dashboard;
    const servedChoices = {};
    for (const session of dashboard.sessions || []) {
      const choiceId = session.kind === "conversation" ? session.id : (session.conversationId || session.parentId);
      if (choiceId && session.turnChoice) servedChoices[choiceId] = session.turnChoice;
    }
    state.turnChoices = servedChoices;
    applyChrome(config.ui?.locale || config.config?.locale || "zh-CN", config.ui?.strings);
    renderComputerUseHud();
    renderSchedules(schedules.schedules || [], schedules.occurrences || [], schedules.reportDeliveries || [], schedules.reportError === true);
    renderSettings(settings);
    renderAudit(dashboard.sessions || []);
    renderLibrary(library);
    renderOpportunities(opportunities.opportunities || []);
    renderContext(context);
    renderMemoryCandidates(candidates.candidates || []);
    renderSituation(situation, config);
    renderWhatsApp(mobile.status);
    if (!state.modelOptionsLoaded && !state.modelOptionsLoading) void loadModelOptions();
    if (!state.gateways.length && !state.gatewayLoading) void refreshGateways();
    const sessions = state.dashboard.sessions || [];
    const selectedIsConversation = state.selectedId === MAIN_CONVERSATION_ID || (state.selectedId?.startsWith("conversation-") ?? false) || (state.selectedId?.startsWith("whatsapp:") ?? false);
    if (!state.composingNew && (!state.selectedId || (!sessions.some((session) => session.id === state.selectedId) && !selectedIsConversation))) state.selectedId = sessions[0]?.id ?? null;
    renderSessions(sessions);
    if (state.composingNew) {
      state.selectedId = null;
      renderSession(null);
    } else if (state.selectedId) {
      await selectSession(state.selectedId, { quiet: true, scrollToBottom, epoch });
    } else {
      renderSession(null);
    }
    requestAnimationFrame(() => {
      $("startup-screen").classList.add("ready");
      document.querySelector(".app-shell").classList.add("ready");
    });
  } catch (error) {
    announce(error.message, true);
    const startupTip = document.querySelector("#startup-screen .startup-card span");
    if (startupTip && !$("startup-screen").classList.contains("ready")) startupTip.textContent = `连接本地运行时失败：${error.message}（自动重试中…）`;
  } finally {
    state.refreshing = false;
    const pending = state.refreshPending;
    state.refreshPending = null;
    if (pending?.kind === "full") void refresh(pending.options || {});
  }
}
function currentStream() {
  // The stream is keyed by the conversation, not by a task record opened from
  // it, so a child task and its parent share one send slot.
  // 流以对话为键，而不是以从对话打开的任务记录为键；子任务与父对话共用同一个发送槽位。
  const selected = (state.dashboard?.sessions || []).find((session) => session.id === state.selectedId);
  const conversationId = state.selectedId === MAIN_CONVERSATION_ID
    ? state.selectedId
    : selected?.kind === "conversation"
      ? selected.id
      : selected?.conversationId ?? selected?.parentId;
  if (conversationId !== undefined) return state.streams.get(conversationId);
  if (state.newConversationId) return state.streams.get(state.newConversationId);
  return state.streams.get(state.selectedId);
}
function stopActiveTurn() { currentStream()?.stop(); }

function commandPaletteCommands(query = "") {
  const normalized = String(query ?? "").trim().toLowerCase();
  const sessions = (state.dashboard?.sessions || []).filter((session) => session.id !== state.selectedId);
  const visibleSessions = normalized.length === 0 ? sessions.slice(0, 8) : sessions;
  return [
    { id: "new-request", label: "新请求", detail: "打开一个新的云舟输入", icon: "plus", keys: "⌘N", run: () => $("new-session").click() },
    { id: "stop-turn", label: "停止当前回答", detail: "中断正在运行的回合", icon: "close", keys: "Esc", run: () => stopActiveTurn() },
    { id: "workbench-dev", label: "打开文件与轨迹工作台", detail: "文件、变更、轨迹与命令", icon: "layers", run: () => setWorkbenchOpen(true) },
    { id: "theme-system", label: "外观：跟随系统", detail: "使用 macOS 的亮暗设置", icon: "spark", run: () => applyTheme("system") },
    { id: "theme-light", label: "外观：亮色", detail: "中性白与蓝色强调", icon: "spark", run: () => applyTheme("light") },
    { id: "theme-dark", label: "外观：暗色", detail: "低光环境下的工作台", icon: "spark", run: () => applyTheme("dark") },
    { id: "settings-agents", label: "设置：Agent", detail: "模型、网关与 Worker 目录", icon: "users", keys: "⌘,", run: () => { openSettings(); selectSettingsSection("agents"); } },
    { id: "settings-tools", label: "设置：工具与技能", detail: "MCP、技能与市场", icon: "layers", run: () => { openSettings(); selectSettingsSection("tools"); } },
    { id: "settings-memory", label: "设置：记忆与数据", detail: "记忆库、导出与候选", icon: "book", run: () => { openSettings(); selectSettingsSection("memory"); } },
    { id: "settings-audit", label: "设置：审计与轨迹", detail: "回合、运行记录与工具调用", icon: "terminal", run: () => { openSettings(); selectSettingsSection("audit"); } },
    { id: "settings-safety", label: "设置：权限与安全", detail: "自主档位与外部动作确认", icon: "shield", run: () => { openSettings(); selectSettingsSection("safety"); } },
    ...visibleSessions.map((session) => ({
      id: `session-${session.id}`,
      label: session.title || session.preview || session.id,
      detail: session.kind === "conversation" ? "打开对话" : "打开任务记录",
      icon: "chat",
      search: `${session.id} ${session.title || ""} ${session.preview || ""}`,
      run: () => { void selectSession(session.id, { scrollToBottom: true }); },
    })),
  ];
}

function filterCommandPaletteItems(items, query = "") {
  const normalized = String(query ?? "").trim().toLowerCase();
  if (normalized.length === 0) return items;
  const rank = (item) => {
    const label = String(item.label ?? "").toLowerCase();
    const detail = String(item.detail ?? "").toLowerCase();
    const search = String(item.search ?? "").toLowerCase();
    if (label === normalized) return 0;
    if (label.startsWith(normalized)) return 1;
    if (label.includes(normalized)) return 2;
    if (detail.includes(normalized)) return 3;
    if (search.includes(normalized)) return 4;
    return -1;
  };
  return items
    .map((item, index) => ({ item, index, rank: rank(item) }))
    .filter((entry) => entry.rank >= 0)
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map((entry) => entry.item);
}

function renderCommandPalette(query = "") {
  const normalized = query.trim().toLowerCase();
  const all = commandPaletteCommands(normalized);
  const items = filterCommandPaletteItems(all, normalized);
  state.commandPaletteItems = items;
  state.commandPaletteIndex = Math.min(state.commandPaletteIndex, Math.max(0, items.length - 1));
  const list = $("command-palette-list");
  if (!list) return;
  list.innerHTML = items.length === 0
    ? `<div class="command-palette__empty">没有匹配的动作</div>`
    : items.map((item, index) => `<button class="command-palette__item" type="button" role="option" id="command-palette-item-${index}" aria-selected="${index === state.commandPaletteIndex}" data-command-id="${escape(item.id)}">${icon(item.icon)}<span><strong>${escape(item.label)}</strong><small>${escape(item.detail)}</small></span>${item.keys ? `<em>${escape(item.keys)}</em>` : ""}</button>`).join("");
  const active = list.querySelector(`[data-command-id="${CSS.escape(items[state.commandPaletteIndex]?.id || "")}"]`);
  active?.setAttribute("aria-selected", "true");
  $("command-palette-input")?.setAttribute("aria-activedescendant", items.length === 0 ? "" : `command-palette-item-${state.commandPaletteIndex}`);
}

function openCommandPalette(query = "") {
  if (state.commandPaletteOpen) {
    $("command-palette-input")?.focus();
    return;
  }
  state.commandPaletteOpen = true;
  state.commandPaletteIndex = 0;
  state.commandPaletteReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const modal = $("command-palette");
  modal?.setAttribute("aria-hidden", "false");
  setModalInert(true);
  const input = $("command-palette-input");
  if (input) {
    input.value = query;
    renderCommandPalette(query);
    input.focus();
  }
}

function closeCommandPalette({ restoreFocus = true } = {}) {
  if (!state.commandPaletteOpen) return;
  state.commandPaletteOpen = false;
  $("command-palette")?.setAttribute("aria-hidden", "true");
  setModalInert(false);
  const previous = state.commandPaletteReturnFocus;
  state.commandPaletteReturnFocus = null;
  if (restoreFocus && previous instanceof HTMLElement && document.contains(previous)) previous.focus();
}

function runCommandPaletteItem(item) {
  if (!item) return;
  closeCommandPalette({ restoreFocus: false });
  item.run();
}

function handleCommandPaletteKeydown(event) {
  if (!state.commandPaletteOpen) return;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    closeCommandPalette();
    return;
  }
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const count = state.commandPaletteItems.length;
    if (count === 0) return;
    state.commandPaletteIndex = (state.commandPaletteIndex + (event.key === "ArrowDown" ? 1 : -1) + count) % count;
    renderCommandPalette($("command-palette-input")?.value || "");
    return;
  }
  if (event.key === "Enter") {
    event.preventDefault();
    runCommandPaletteItem(state.commandPaletteItems[state.commandPaletteIndex]);
  }
}

function slashCommands() {
  const themeOptions = [
    { value: "system", label: "跟随系统", detail: "使用 macOS 的亮暗设置", match: "system" },
    { value: "light", label: "亮色", detail: "暖纸底与墨绿强调", match: "light" },
    { value: "dark", label: "暗色", detail: "低光环境下的工作台", match: "dark" },
  ];
  return [
    { command: "/new", label: "新请求", detail: "清空当前输入并开始一个新的云舟输入", icon: "plus", run: () => $("new-session").click() },
    { command: "/stop", label: "停止当前回答", detail: "中断正在运行的回合", icon: "close", run: () => stopActiveTurn() },
    { command: "/dark", label: "外观：暗色", detail: "切换到低光工作台", icon: "spark", run: () => applyTheme("dark") },
    { command: "/light", label: "外观：亮色", detail: "切换到暖纸底亮色", icon: "spark", run: () => applyTheme("light") },
    { command: "/system", label: "外观：跟随系统", detail: "使用 macOS 的亮暗设置", icon: "spark", run: () => applyTheme("system") },
    {
      command: "/theme", label: "外观主题", detail: "切换 system / light / dark", icon: "spark",
      argument: {
        options: () => themeOptions,
        apply: (value) => {
          applyTheme(value);
          announce(`外观已切换为 ${themeOptions.find((item) => item.value === value)?.label ?? value}。`);
        },
      },
    },
    {
      command: "/model", label: "模型", detail: "为当前对话选择模型", icon: "cpu",
      argument: {
        options: () => selectableModels()
          .filter((model) => String(model.value || "").trim())
          .map((model) => ({ value: model.value, label: model.label, detail: "模型", match: model.value })),
        acceptUnknownWhenEmpty: true,
        apply: (value) => {
          if (!String(value || "").trim()) return;
          applyComposerChoice({ model: value });
          announce(`模型已设置为 ${value}。`);
        },
      },
    },
    {
      command: "/effort", label: "推理强度", detail: "为当前对话选择推理强度", icon: "cpu",
      argument: {
        options: () => {
          const current = effectiveComposerChoice(readTurnChoice(activeConversationId()));
          return declaredReasoningLevelsFor(current.model)
            .map((level) => ({ value: level, label: effortLevelLabel(level), detail: "推理强度", match: level }));
        },
        apply: (value) => {
          if (!String(value || "").trim()) return;
          applyComposerChoice({ effort: value });
          announce(`推理强度已设置为 ${value}。`);
        },
      },
    },
    {
      command: "/search", label: "搜索", detail: "在命令面板中搜索会话与动作", icon: "search",
      argument: { freeform: true, apply: (value) => openCommandPalette(value) },
    },
    { command: "/settings", label: "打开设置", detail: "模型、工具、记忆与权限", icon: "settings", run: () => openSettings() },
    { command: "/audit", label: "打开审计", detail: "查看回合与运行记录", icon: "terminal", run: () => { openSettings(); selectSettingsSection("audit"); } },
    { command: "/memory", label: "打开记忆", detail: "查看记忆库与导出", icon: "book", run: () => { openSettings(); selectSettingsSection("memory"); } },
    { command: "/help", label: "打开命令面板", detail: "搜索会话与全部动作", icon: "search", run: () => openCommandPalette() },
  ];
}

function slashQuery(value) {
  const text = String(value ?? "");
  if (!text.startsWith("/") || text.includes("\n")) return undefined;
  const body = text.slice(1);
  if (body.includes(" ") || body.includes("\t")) return undefined;
  return body.toLowerCase();
}

function parseSlashInput(value) {
  const text = String(value ?? "");
  if (!text.startsWith("/") || text.includes("\n")) return undefined;
  const match = /^\/([^ \t\r\n]*)(?:[ \t]+([\s\S]*))?$/.exec(text);
  if (match === null) return undefined;
  const rawArgs = match[2];
  return { token: (match[1] ?? "").toLowerCase(), args: (rawArgs ?? "").trim(), hasArguments: rawArgs !== undefined };
}

function slashArgumentItems(command, args) {
  const spec = command.argument;
  if (spec === undefined) return { items: [], error: "" };
  if (spec.freeform === true) {
    return {
      items: [{
        key: `${command.command}:run`,
        label: args ? `搜索：${args}` : "打开命令面板",
        detail: command.detail,
        icon: command.icon,
        badge: args ? `${command.command} ${args}` : command.command,
        run: () => spec.apply(args),
      }],
      error: "",
    };
  }
  const options = (spec.options === undefined ? [] : spec.options()).filter((option) => String(option.value ?? "").trim());
  const needle = args.toLowerCase();
  const matched = options
    .filter((option) => needle.length === 0 || `${option.value} ${option.label} ${option.match ?? ""}`.toLowerCase().includes(needle))
    .sort((left, right) => {
      const leftRank = (left.value.toLowerCase() === needle || (left.match ?? "").toLowerCase() === needle) ? 0 : 1;
      const rightRank = (right.value.toLowerCase() === needle || (right.match ?? "").toLowerCase() === needle) ? 0 : 1;
      return leftRank - rightRank;
    });
  if (matched.length === 0 && needle.length > 0) {
    if (spec.acceptUnknownWhenEmpty === true && options.length === 0) {
      matched.push({ value: args, label: args, detail: "按输入设置（模型列表尚未加载）", match: args });
    } else {
      return { items: [], error: `${command.command} 没有匹配「${args}」的参数。` };
    }
  }
  return {
    items: matched.map((option) => ({
      key: `${command.command}:${option.value}`,
      label: option.label,
      detail: option.detail ?? command.detail,
      icon: command.icon,
      badge: `${command.command} ${option.value}`,
      run: () => spec.apply(option.value),
    })),
    error: "",
  };
}

function slashCommandItem(command) {
  return { key: command.command, label: command.label, detail: command.detail, icon: command.icon, badge: command.command, run: command.run };
}

function renderSlashMenu() {
  const input = $("query");
  const menu = $("slash-menu");
  if (!(input instanceof HTMLTextAreaElement) || !(menu instanceof HTMLElement)) return;
  const parsed = parseSlashInput(input.value);
  if (parsed === undefined) {
    closeSlashMenu();
    return;
  }
  const commands = slashCommands();
  const exact = commands.find((command) => command.command === `/${parsed.token}`);
  let items = [];
  let error = "";
  if (parsed.hasArguments) {
    if (exact === undefined) {
      closeSlashMenu();
      return;
    }
    if (exact.argument === undefined) {
      error = `${exact.command} 不接受参数。`;
    } else {
      const result = slashArgumentItems(exact, parsed.args);
      items = result.items;
      error = result.error;
    }
  } else if (parsed.token.length === 0) {
    items = commands.map(slashCommandItem);
  } else if (exact !== undefined) {
    if (exact.argument === undefined) {
      items = [slashCommandItem(exact)];
    } else {
      const result = slashArgumentItems(exact, "");
      items = result.items;
      error = result.error;
    }
  } else {
    items = commands
      .filter((command) => command.command.slice(1).startsWith(parsed.token) || command.label.toLowerCase().includes(parsed.token))
      .map(slashCommandItem);
  }
  if (items.length === 0 && error.length === 0) {
    closeSlashMenu();
    return;
  }
  state.slashItems = items;
  state.slashError = error;
  state.slashIndex = Math.min(state.slashIndex, Math.max(0, items.length - 1));
  menu.hidden = false;
  const hint = error.length > 0 ? "参数需要修正 · Esc 关闭" : "快捷命令 · ↑↓ 选择 · Enter 执行 · Esc 关闭";
  const rows = items.map((item, index) =>
    `<button class="slash-menu__item" type="button" tabindex="-1" role="option" id="slash-item-${index}" aria-selected="${index === state.slashIndex}" data-slash-key="${escape(item.key)}">${icon(item.icon)}<span><strong>${escape(item.label)}</strong><small>${escape(item.detail)}</small></span><code>${escape(item.badge)}</code></button>`).join("");
  menu.innerHTML = `<div class="slash-menu__hint" aria-hidden="true">${escape(hint)}</div>${error.length > 0 ? `<div class="slash-menu__error" role="alert">${escape(error)}</div>` : rows}`;
  if (items.length > 0) menu.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  input.setAttribute("aria-expanded", "true");
  if (items.length > 0) input.setAttribute("aria-activedescendant", `slash-item-${state.slashIndex}`);
  else input.removeAttribute("aria-activedescendant");
}

function closeSlashMenu() {
  closeMentionMenu();
  state.slashItems = [];
  state.slashIndex = 0;
  state.slashError = "";
  const menu = $("slash-menu");
  if (menu instanceof HTMLElement) {
    menu.hidden = true;
    menu.innerHTML = "";
  }
  const input = $("query");
  if (input instanceof HTMLTextAreaElement) {
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
  }
}

function executeSlashCommand(item) {
  if (item === undefined) return;
  const input = $("query");
  if (input instanceof HTMLTextAreaElement) input.value = "";
  resizeComposer();
  closeSlashMenu();
  item.run();
}

function handleSlashKeydown(event) {
  if (state.slashItems.length === 0 && !state.slashError) return false;
  if (event.isComposing || event.keyCode === 229) return false;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    closeSlashMenu();
    return true;
  }
  if (state.slashError) {
    if (event.key === "Enter" && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      announce(state.slashError, true);
      return true;
    }
    return false;
  }
  if (state.slashItems.length === 0) return false;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const count = state.slashItems.length;
    state.slashIndex = (state.slashIndex + (event.key === "ArrowDown" ? 1 : -1) + count) % count;
    renderSlashMenu();
    return true;
  }
  if (event.key === "Tab") {
    event.preventDefault();
    executeSlashCommand(state.slashItems[state.slashIndex]);
    return true;
  }
  if (event.key === "Enter" && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
    event.preventDefault();
    executeSlashCommand(state.slashItems[state.slashIndex]);
    return true;
  }
  return false;
}

let mentionTimer = null;
let mentionEpoch = 0;

function mentionQueryAt(value, caret = String(value ?? "").length) {
  const text = String(value ?? "");
  const position = Math.max(0, Math.min(text.length, Number.isFinite(caret) ? caret : text.length));
  const before = text.slice(0, position);
  const match = /(?:^|[ (\t\r\n（])@([^ \t\r\n@]{0,80})$/.exec(before);
  if (match === null) return undefined;
  const query = match[1] ?? "";
  return { query, start: position - query.length - 1 };
}

function insertMention(value, caret, path) {
  const text = String(value ?? "");
  const mention = mentionQueryAt(text, caret);
  if (mention === undefined) return undefined;
  const insertion = `@${path} `;
  return { value: `${text.slice(0, mention.start)}${insertion}${text.slice(caret)}`, caret: mention.start + insertion.length };
}

async function attachMentionSnapshot(item) {
  const path = typeof item?.value === "string" ? item.value : item?.path;
  if (typeof path !== "string" || path.length === 0 || typeof item?.root !== "string" || typeof item?.path !== "string") return;
  if (state.mentionSnapshots.has(path) || state.attachments.some((entry) => entry.fromMention === path)) {
    announce(t("mention-duplicate").replace("{path}", path));
    return;
  }
  if (state.attachments.length >= MAX_ATTACHMENTS) {
    announce(t("mention-budget").replace("{path}", path), true);
    return;
  }
  state.mentionSnapshots.add(path);
  try {
    const snapshot = await api(`/api/mentions/snapshot?root=${encodeURIComponent(item.root)}&path=${encodeURIComponent(item.path)}`);
    if (typeof snapshot?.text !== "string" || snapshot.text.length === 0) return;
    if (state.attachments.some((entry) => entry.fromMention === path)) return;
    if (state.attachments.length >= MAX_ATTACHMENTS || attachmentDocumentCharacters() + snapshot.text.length > MAX_TOTAL_DOCUMENT_CHARS) {
      announce(t("mention-budget").replace("{path}", path), true);
      return;
    }
    const attachment = {
      kind: "document",
      name: typeof snapshot.name === "string" && snapshot.name.length > 0 ? snapshot.name : item.path.split("/").pop() || "file",
      mimeType: typeof snapshot.mimeType === "string" ? snapshot.mimeType : "text/plain",
      text: snapshot.text,
      size: Number.isFinite(snapshot.bytes) ? snapshot.bytes : snapshot.text.length,
      fromMention: path,
    };
    state.attachments.push(attachment);
    prefetchAttachmentPayload(attachment);
    renderAttachments();
    announce(t(snapshot.truncated === true ? "mention-attached-truncated" : "mention-attached").replace("{path}", path));
  } catch (error) {
    const message = error && typeof error === "object" && typeof error.message === "string" ? error.message : "";
    const code = error && typeof error === "object" ? error.code : undefined;
    if (code === "document-helper-unavailable" || /needs the desktop app's document tool/i.test(message)) {
      announce(t("mention-document-helper-unavailable").replace("{path}", path), true);
    } else {
      announce(t("mention-snapshot-failed").replace("{path}", path).replace("{reason}", message), true);
    }
  } finally {
    state.mentionSnapshots.delete(path);
  }
}

function renderMentionMenu() {
  const input = $("query");
  const menu = $("mention-menu");
  if (!(input instanceof HTMLTextAreaElement) || !(menu instanceof HTMLElement)) return;
  if (state.mentionItems.length === 0) {
    closeMentionMenu();
    return;
  }
  state.mentionIndex = Math.min(state.mentionIndex, state.mentionItems.length - 1);
  menu.hidden = false;
  menu.innerHTML = `<div class="slash-menu__hint" aria-hidden="true">文件提及 · ↑↓ 选择 · Enter 插入并附加 · Esc 关闭</div>${state.mentionItems.map((item, index) => {
    const name = item.path.split("/").pop() || item.path;
    return `<button class="slash-menu__item" type="button" tabindex="-1" role="option" id="mention-item-${index}" aria-selected="${index === state.mentionIndex}" data-mention-index="${index}">${icon("folder")}<span><strong>${escape(name)}</strong><small>${escape(item.path)} · ${escape(item.rootNote || "")}</small></span><code>@${escape(item.path)}</code></button>`;
  }).join("")}`;
  menu.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  input.setAttribute("aria-expanded", "true");
  input.setAttribute("aria-activedescendant", `mention-item-${state.mentionIndex}`);
}

function closeMentionMenu() {
  mentionEpoch += 1;
  if (mentionTimer !== null) {
    clearTimeout(mentionTimer);
    mentionTimer = null;
  }
  const wasOpen = state.mentionItems.length > 0 || state.mentionQuery !== null;
  state.mentionItems = [];
  state.mentionIndex = 0;
  state.mentionQuery = null;
  const menu = $("mention-menu");
  if (menu instanceof HTMLElement) {
    menu.hidden = true;
    menu.innerHTML = "";
  }
  const input = $("query");
  if (input instanceof HTMLTextAreaElement && wasOpen && state.slashItems.length === 0 && !state.slashError) {
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
  }
}

function updateMentionMenu() {
  const input = $("query");
  if (!(input instanceof HTMLTextAreaElement)) return;
  const mention = mentionQueryAt(input.value, input.selectionStart ?? input.value.length);
  if (mention === undefined) {
    closeMentionMenu();
    return;
  }
  if (state.mentionQuery === mention.query) return;
  state.mentionQuery = mention.query;
  mentionEpoch += 1;
  const epoch = mentionEpoch;
  if (mentionTimer !== null) clearTimeout(mentionTimer);
  mentionTimer = window.setTimeout(() => {
    mentionTimer = null;
    void api(`/api/mentions?q=${encodeURIComponent(mention.query)}`).then((result) => {
      if (epoch !== mentionEpoch) return;
      state.mentionItems = (Array.isArray(result?.mentions) ? result.mentions : []).slice(0, 12);
      state.mentionIndex = 0;
      renderMentionMenu();
    }).catch(() => {
      if (epoch === mentionEpoch) closeMentionMenu();
    });
  }, 120);
}

function selectMention(index) {
  const input = $("query");
  const item = state.mentionItems[index];
  if (!(input instanceof HTMLTextAreaElement) || item === undefined) return;
  const next = insertMention(input.value, input.selectionStart ?? input.value.length, item.value ?? item.path);
  if (next === undefined) {
    closeMentionMenu();
    return;
  }
  input.value = next.value;
  input.setSelectionRange(next.caret, next.caret);
  closeMentionMenu();
  resizeComposer();
  input.focus();
  void attachMentionSnapshot(item);
}

function handleMentionKeydown(event) {
  if (state.mentionItems.length === 0) return false;
  if (event.isComposing || event.keyCode === 229) return false;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    closeMentionMenu();
    return true;
  }
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const count = state.mentionItems.length;
    state.mentionIndex = (state.mentionIndex + (event.key === "ArrowDown" ? 1 : -1) + count) % count;
    renderMentionMenu();
    return true;
  }
  if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey && !event.metaKey && !event.ctrlKey)) {
    event.preventDefault();
    selectMention(state.mentionIndex);
    return true;
  }
  return false;
}

$("query")?.addEventListener("input", () => {
  if (voiceInput.state !== "idle") cancelVoiceInput({ restore: false });
  state.slashIndex = 0;
  renderSlashMenu();
  if (state.slashItems.length > 0 || state.slashError) closeMentionMenu();
  else updateMentionMenu();
});
$("slash-menu")?.addEventListener("click", (event) => {
  const item = event.target.closest("[data-slash-key]");
  if (item) executeSlashCommand(state.slashItems.find((candidate) => candidate.key === item.dataset.slashKey));
});
$("mention-menu")?.addEventListener("click", (event) => {
  const item = event.target.closest("[data-mention-index]");
  if (item) selectMention(Number(item.dataset.mentionIndex));
});
$("query")?.addEventListener("click", updateMentionMenu);
document.addEventListener("click", (event) => {
  if (!(event.target instanceof Element) || !event.target.closest("#slash-menu, #mention-menu, #query")) {
    closeSlashMenu();
    closeMentionMenu();
  }
});

$("command-palette-input")?.addEventListener("input", (event) => {
  state.commandPaletteIndex = 0;
  renderCommandPalette(event.target instanceof HTMLInputElement ? event.target.value : "");
});
$("command-palette-input")?.addEventListener("keydown", handleCommandPaletteKeydown);
$("command-palette-list")?.addEventListener("click", (event) => {
  const button = event.target.closest("[data-command-id]");
  if (!button) return;
  runCommandPaletteItem(state.commandPaletteItems.find((item) => item.id === button.dataset.commandId));
});
$("command-palette")?.addEventListener("click", (event) => {
  if (event.target.closest("[data-command-close]")) closeCommandPalette();
});
$("config-theme")?.addEventListener("change", (event) => {
  if (event.target instanceof HTMLSelectElement) applyTheme(event.target.value);
});


async function queueFollowUp(conversationId, text) {
  const trimmed = String(text ?? "").trim();
  if (trimmed.length === 0) {
    announce("请输入想补充的内容。", true);
    return;
  }
  const headers = { "content-type": "application/json" };
  if (window.CLONE_AI_TOKEN) headers["x-clone-ai-token"] = window.CLONE_AI_TOKEN;
  try {
    const response = await fetch("/api/main-agent/queue", {
      method: "POST",
      headers,
      body: JSON.stringify({ conversationId, text: trimmed }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      announce(payload.error || `排队失败：${response.status}`, true);
      return;
    }
    $("query").value = "";
    resizeComposer();
    const live = document.querySelector(".log-entry--live");
    if (live) {
      const note = document.createElement("div");
      note.className = "log-step";
      note.dataset.queuedFollowUp = String(payload.id || "");
      note.innerHTML = `<span class="log-step-label">已排队</span><div class="log-step-body">${richText(trimmed)}</div>`;
      live.querySelector(".log-entry-body")?.appendChild(note);
    }
    announce("已排入当前回合；下一次模型调用前会看到。");
  } catch (error) {
    announce(error.message, true);
  }
}
/**
 * The send slot reflects the selected conversation, not the whole window.
 * 发送槽位反映所选对话的状态，而不是整个窗口。
 */
function composerDraftHasContent() {
  const query = $("query");
  const text = typeof query?.value === "string" ? query.value.trim() : "";
  return text.length > 0 || state.attachments.length > 0 || state.attachmentsPending.length > 0;
}
function composerHintText(running) {
  const key = running ? "composer-hint-running" : "composer-hint-idle";
  const value = t(key);
  if (value && value !== key) return { key, text: value };
  if (state.locale === "en") {
    return {
      key,
      text: running
        ? "Enter to add guidance for the next step · Shift+Enter for a new line · Esc to stop"
        : "Enter to send · Shift+Enter for a new line",
    };
  }
  return {
    key,
    text: running
      ? "Enter 立即补充（当前步骤后生效）· Shift + Enter 换行 · Esc 停止"
      : "Enter 发送 · Shift + Enter 换行",
  };
}
function syncComposerHint() {
  const hint = document.querySelector(".composer-hint");
  if (!hint) return;
  const { key, text } = composerHintText(currentStream() !== undefined);
  hint.dataset.i18n = key;
  hint.textContent = text;
}
function syncComposerSendState() {
  const submit = $("submit");
  if (!submit) return;
  const running = currentStream() !== undefined;
  const stopping = running && !composerDraftHasContent();
  submit.hidden = false;
  submit.classList.toggle("stop", stopping);
  submit.classList.toggle("send", !stopping);
  submit.type = stopping ? "button" : "submit";
  submit.dataset.action = stopping ? "stop" : "send";
  const labelKey = stopping ? "stop-turn" : "send";
  if (submit.getAttribute("data-i18n") !== labelKey) {
    submit.setAttribute("data-i18n", labelKey);
    submit.setAttribute("aria-label", t(labelKey));
  }
  submit.disabled = state.routing === true;
}
function handleComposerActionClick(event) {
  const button = event.currentTarget;
  if (!button?.dataset || button.dataset.action !== "stop") return;
  event.preventDefault();
  stopActiveTurn();
}
function syncComposer() {
  const voiceButton = $("voice-input");
  if (voiceButton) {
    const unsupported = typeof window === "undefined" || typeof window.CloneNative?.startVoiceInput !== "function";
    voiceButton.disabled = unsupported || state.routing === true;
  }
  syncComposerSendState();
  syncComposerHint();
  renderComposerChoice();
}
function stallTimerSleepGap(armedAt, now, timeoutMs) {
  return now - armedAt > timeoutMs + Math.max(60_000, Math.floor(timeoutMs / 2));
}
function queuedInputFromStreamEvent(event, payload, current = null) {
  if (event === "queued-input") return payload ?? {};
  if (event === "done" && payload?.queued === true) return current ?? payload;
  return current;
}
async function createSession(query) { const button = $("submit"); button.disabled = true; rememberCurrentScroll();
  // Each task is its own Main Agent conversation: it carries its own history and
  // can run while another task's subtasks are still executing. A message sent
  // from a task record goes to the conversation that spawned it.
  // 每个任务都是自己的 Main Agent 对话：有自己的历史，可以在另一个任务的子任务仍在执行时
  // 运行。从任务记录发出的消息进入派生它的对话。
  const selectedSession = (state.dashboard?.sessions || []).find((session) => session.id === state.selectedId);
  // A task with no conversation has no thread to continue. Sending from its
  // record routes a new request instead of silently entering the main thread.
  // 没有对话的任务没有可续的线程；从它的记录发送会走新请求路由，而不是悄悄进入主线程。
  const standaloneTask = selectedSession !== undefined
    && selectedSession.kind !== "conversation"
    && selectedSession.conversationId === undefined
    && selectedSession.parentId === undefined;
  // The first screen can be a bare welcome page (no selectedId and no
  // composingNew flag). Treat a send there as a new request so it gets a
  // newConversationId and a live-view owner just like "新请求".
  // 首屏可能是没有 selectedId、也没有 composingNew 的纯欢迎页；从这里直接发送同样属于
  // 新请求，需要 newConversationId 与实时视图归属。
  const startedFromWelcome = !state.selectedId && selectedSession === undefined;
  if (startedFromWelcome) state.composingNew = true;
  // A new request has no Main Agent yet: the router chooses one below. A
  // message sent inside a conversation (or under a child task) goes to that
  // conversation.
  // 新请求还没有 Main Agent：路由器在下方选择。在对话里（或子任务下）发送则进入该对话。
  const pendingComposingConversation = state.composingNew && typeof state.newConversationId === "string"
    ? state.newConversationId
    : "";
  let conversationId = pendingComposingConversation || (state.composingNew || standaloneTask
    ? ""
    : selectedSession?.kind === "conversation"
      ? selectedSession.id
      : selectedSession?.conversationId ?? selectedSession?.parentId ?? "");
  if (conversationId && state.streams.has(conversationId)) {
    if (state.attachments.length > 0) {
      announce("当前回合仍在处理中；附件请等它结束后再发送。", true);
      syncComposer();
      return;
    }
    await queueFollowUp(conversationId, query);
    syncComposer();
    return;
  }
  const wasComposing = state.composingNew || standaloneTask;
  const routeContext = state.routeContext
    ?? (standaloneTask ? { kind: "task", id: selectedSession.id } : null);
  state.routeContext = null;
  // The composer's pickers are the owner's choice for this turn. Read them
  // before the first await: a change made while routing belongs to the next
  // turn, not to this one.
  // 输入框的选择器代表所有者对本次请求的选择。在第一个 await 之前读取：路由期间改选
  // 属于下一回合，而不是这一回合。
  const sentChoice = readTurnChoice(activeConversationId());
  const ownedSelection = () => state.selectedId === conversationId
    || (state.composingNew && state.newConversationId === conversationId)
    || (standaloneTask && state.newConversationId === conversationId);
  // The message and a live reply card appear before the request is sent. A model
  // call can take many seconds, and until now the composer kept the text and the
  // conversation showed nothing, so the app looked frozen mid-thought.
  // 消息与实时回复卡片在请求发出之前就出现。模型调用可能耗时数秒，而此前输入框保留原文、
  // 会话区毫无变化，应用看起来就像在思考中卡住了。
  // The owner can press Enter while a selection is still being read. Wait for
  // the latest batch (a new batch may have started while we waited) so the file
  // is part of this message instead of appearing in the next one.
  // 选择仍在读取时，所有者就可能按回车。等待最新批次（等待期间可能又开始了新批次），
  // 让文件进入本条消息，而不是出现在下一条里。
  let waitedBatch;
  do { waitedBatch = attachmentBatch; await waitedBatch; } while (waitedBatch !== attachmentBatch);
  const outgoingAttachments = [...state.attachments];
  // A pending chip made the submit handler accept the Enter press, but every
  // file in the batch may have been rejected. Do not start an empty turn, and
  // keep the route context so a retry still goes to the intended conversation.
  // 占位 chip 让提交处理器接受了回车，但整批文件可能都被拒绝。不要启动空回合，并保留路由
  // 上下文，使重试仍进入预期的对话。
  if (query.length === 0 && outgoingAttachments.length === 0) {
    announce("请输入你想推进的事情，或添加图片/视频/文档。", true);
    state.routeContext = routeContext;
    syncComposer();
    return;
  }
  // The live card shares these preview URLs. A later removal from the composer
  // must not revoke a URL the connected card still displays; unload or a
  // replaced card releases it.
  // 实时卡片与输入框共用这些预览 URL。之后从输入框移除时，不能撤销已连接卡片仍在显示的
  // URL；由页面卸载或被替换的卡片释放。
  for (const item of outgoingAttachments) item.livePreview = true;
  // Start encoding before routing: the route decision may take a model round
  // trip, and the bytes can be prepared while it runs.
  // 在路由之前开始编码：路由决定可能要走一次模型往返，字节可以在它运行期间准备好。
  const attachmentRequest = attachmentsForRequest(outgoingAttachments);
  state.attachments = [];
  renderAttachments();
  $("query").value = ""; resizeComposer();
  // Sending a new request consumes the staged new-request draft.
  // 发送新请求会消耗已暂存的新请求草稿。
  if (state.composingNew) state.drafts.delete("__new-request__");
  closeMentionMenu();
  document.body.classList.remove("empty-conversation");
  const inner = $("conversation-inner");
  const welcome = inner.querySelector(".welcome"); if (welcome) inner.innerHTML = "";
  const attachmentMarkup = outgoingAttachments.map((item) => item.kind === "document" || item.kind === "binary-document"
    ? `<div class="message-attachment-doc">${documentIcon}<span><b>${escape(shortName(item.name, 28))}</b><small>${escape(formatBytes(item.size))}</small></span></div>`
    : `<img src="${item.previewUrl}" alt="${escape(item.name)}" />`).join("");
  // The live turn already reads as an exchange: the owner's request is the
  // right-hand bubble, and the pending card plus the streamed reply sit in the
  // left-hand section. When the turn settles, the server's turn log renders the
  // same two sides, so settling does not change the conversation's shape.
  // 实时回合已经读成一次交流：所有者的请求是靠右的气泡，等待卡与流式回复在左侧章节里。
  // 回合结束后，服务端的回合日志渲染同样的两侧，因此落定不会改变对话的形状。
  const queryCard = document.createElement("article");
  queryCard.className = "turn-query";
  queryCard.setAttribute("aria-label", "你的请求");
  queryCard.innerHTML = `<div class="turn-query-bubble"><span class="turn-query-who">你</span><div class="turn-query-text">${richText(query || "（已发送附件）")}</div>${attachmentMarkup ? `<div class="message-attachments">${attachmentMarkup}</div>` : ""}</div><button class="copy-message-button turn-query-copy" type="button" data-copy-live-query aria-label="复制你的请求">复制</button>`;
  const queryCopyButton = queryCard.querySelector("[data-copy-live-query]");
  if (queryCopyButton) liveCopySources.set(queryCopyButton, () => query);
  inner.appendChild(queryCard);
  const card = document.createElement("article"); card.className = "log-entry log-entry--live";
  card.dataset.logStatus = "started";
  card.innerHTML = `<div class="log-entry-head"><span class="log-entry-kicker">clone-ai</span><span class="log-badge log-badge--info" data-live-status>运行中</span><small>${time(new Date().toISOString())}</small><button class="copy-message-button" type="button" data-copy-live-reply aria-label="复制回复" hidden>复制</button></div><div class="log-entry-body"><div class="log-step"><div class="log-step-body"><div class="clone-card"><div class="response-pending" data-response-pending role="status" aria-live="polite"><span class="response-pending__pulse" aria-hidden="true"><i></i><i></i><i></i></span><div class="response-pending__copy"><strong data-pending-title>${escape(t("pending-connect-title"))}</strong><p data-pending-detail>${escape(t("pending-connect-detail"))}</p><div class="response-pending__track" aria-hidden="true"></div></div><span class="response-pending__time" data-pending-elapsed>${escape(t("pending-elapsed").replace("{seconds}", "0"))}</span></div><div class="clone-text" data-streaming="1" hidden></div></div></div></div></div>`;
  inner.appendChild(card);
  state.sessionEpoch = (state.sessionEpoch || 0) + 1;
  state.signatures.conversation = null;
  $("conversation").setAttribute("aria-busy", "true");
  const target = card.querySelector(".clone-text");
  const liveStatus = card.querySelector("[data-live-status]");
  const liveCopyButton = card.querySelector("[data-copy-live-reply]");
  const pending = card.querySelector("[data-response-pending]");
  const pendingTitle = card.querySelector("[data-pending-title]");
  const pendingDetail = card.querySelector("[data-pending-detail]");
  const pendingElapsed = card.querySelector("[data-pending-elapsed]");
  pendingElapsed?.setAttribute("aria-hidden", "true");
  const pendingStartedAt = performance.now();
  const pendingStages = [
    { at: 0, title: "pending-connect-title", detail: "pending-connect-detail" },
    { at: 4, title: "pending-think-title", detail: "pending-think-detail" },
    { at: 10, title: "pending-slow-title", detail: "pending-slow-detail" },
    { at: 20, title: "pending-long-title", detail: "pending-long-detail" },
  ];
  let pendingStage = -1;
  let pendingTimer = null;
  const updatePending = () => {
    const seconds = Math.max(0, Math.floor((performance.now() - pendingStartedAt) / 1000));
    const nextStage = pendingStages.reduce((selected, stage, index) => seconds >= stage.at ? index : selected, 0);
    if (nextStage !== pendingStage) {
      pendingStage = nextStage;
      pendingTitle.textContent = t(pendingStages[nextStage].title);
      pendingDetail.textContent = t(pendingStages[nextStage].detail);
      pending.dataset.phase = String(nextStage);
    }
    pendingElapsed.textContent = t("pending-elapsed").replace("{seconds}", String(seconds));
  };
  const noteTool = (payload) => {
    // The question blocks the turn; pull the dashboard now so the buttons
    // appear without waiting for the next three-second poll. The broker records
    // the question inside the tool call, just after this started event.
    // 问题会阻塞回合；立即拉一次 Dashboard，让按钮不必等下一次三秒轮询。经纪人在这个
    // started 事件之后、工具调用内部登记问题。
    if (payload.tool === "ask_owner" && payload.phase === "started") {
      window.setTimeout(() => { void refresh({ preserveScroll: true }); }, 250);
    }
  };
  const revealResponse = () => {
    if (pendingTimer !== null) {
      clearInterval(pendingTimer);
      pendingTimer = null;
    }
    if (pending && !pending.hidden) pending.hidden = true;
    target.hidden = false;
    target.classList.add("is-streaming");
    if (liveCopyButton) liveCopyButton.hidden = false;
  };
  updatePending();
  pendingTimer = window.setInterval(updatePending, 1000);
  $("conversation").scrollTop = $("conversation").scrollHeight;

  const turnId = globalThis.crypto?.randomUUID?.() || `turn-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const turnStartedAt = new Date().toISOString();
  const liveView = { conversationId: null, viewId: state.selectedId ?? null, nodes: [queryCard, card], snapshot: null };
  if (state.liveViews && typeof state.liveViews.set === "function") state.liveViews.set(turnId, liveView);
  let streamRegistered = false;
  let queuedInput = null;
  let reply = ""; let result = null; let failed = false; let failure = ""; let failureSummary = ""; let failureGuidance = ""; let failureCancelled = false; let stillOurs = false;
  if (liveCopyButton) liveCopySources.set(liveCopyButton, () => reply);
  let replyFrame = null;
  const viewport = $("conversation");
  const cancelReplyFrame = () => {
    if (replyFrame === null) return;
    cancelAnimationFrame(replyFrame);
    replyFrame = null;
  };
  const flushReplyFrame = () => {
    replyFrame = null;
    const follow = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= SCROLL_BOTTOM_THRESHOLD;
    target.innerHTML = streamingRichText(reply);
    if (follow) viewport.scrollTop = viewport.scrollHeight;
    else updateScrollBottom();
  };
  const controller = new AbortController();
  // A user stop is not a timeout: the message says who ended the turn.
  // 用户停止不是超时：提示会说明是谁结束了回合。
  let stoppedByOwner = false;
  const stopTurn = () => {
    stoppedByOwner = true;
    controller.abort();
  };
  state.routing = false;
  const STALL_TIMEOUT_MS = 180_000;
  let stallTimer = null;
  const armStallTimer = () => {
    if (stallTimer !== null) clearTimeout(stallTimer);
    const armedAt = Date.now();
    stallTimer = window.setTimeout(() => {
      // A closed lid freezes the page; its overdue timers run at once on wake.
      // A gap far wider than the window is sleep, not a stalled server: wait a
      // full window again instead of cancelling work that is still running.
      // 合盖会冻结页面，逾期的计时器在唤醒时立即执行。远大于窗口的间隔是休眠而不是服务端
      // 停滞：再等一个完整窗口，而不是取消仍在进行的工作。
      if (stallTimerSleepGap(armedAt, Date.now(), STALL_TIMEOUT_MS)) {
        armStallTimer();
        return;
      }
      controller.abort();
    }, STALL_TIMEOUT_MS);
  };
  armStallTimer();
  try {
    const headers = { "content-type": "application/json" };
    if (window.CLONE_AI_TOKEN) headers["x-clone-ai-token"] = window.CLONE_AI_TOKEN;
    if (wasComposing && !conversationId) {
      // The owner typed a new request; Clone AI decides whether it continues a
      // conversation or starts a new Main Agent. The pending card is already
      // visible, so a model tie-break shows as normal thinking time.
      // 所有者输入的是一个新请求；由 Clone AI 判断它是继续某个对话还是新开 Main Agent。
      // 等待卡已经可见，因此模型裁决只表现为正常的思考时间。
      state.routing = true;
      try {
        const route = await api("/api/main-agent/route", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: query, turnId, ...(routeContext === null ? {} : { context: routeContext }) }),
        });
        conversationId = typeof route.conversationId === "string" && route.conversationId.length > 0
          ? route.conversationId
          : mintConversationId();
        state.newConversationId = conversationId;
        announce(route.decision === "continue" ? "clone-ai 判断这次沿用相关对话。" : "clone-ai 判断这次新开一个云舟。");
      } catch {
        conversationId = mintConversationId();
        state.newConversationId = conversationId;
        announce("无法判断用哪个云舟，已新开一个。", true);
      } finally {
        state.routing = false;
      }
    }
    if (!conversationId) conversationId = mintConversationId();
    if (wasComposing && !state.newConversationId) state.newConversationId = conversationId;
    // A conversation keeps its saved choice; an explicit pick in this composer
    // wins and becomes that conversation's choice. A new request without an
    // explicit pick adopts the choice of the conversation the router continued.
    // 对话沿用已保存的选择；本次输入框里的显式选择优先，并写回该对话。没有显式选择的
    // 新请求沿用路由命中的对话的选择。
    let turnModel = sentChoice.model;
    let turnEffort = sentChoice.effort;
    if (wasComposing) {
      const inherited = readTurnChoice(conversationId);
      if (turnModel === "" && turnEffort === "") {
        turnModel = inherited.model;
        turnEffort = inherited.effort;
      }
    }
    // Whatever actually runs belongs to this conversation, including an id
    // minted for the welcome screen; a turn that follows Settings keeps no
    // entry, so the conversation stays on the default.
    // 实际运行的选择属于这个对话，包括在欢迎页现场生成的 id；跟随设置的回合不写条目，
    // 对话保持默认。
    if (turnModel || turnEffort) writeTurnChoice(conversationId, { model: turnModel, effort: turnEffort });
    if (state.streams.has(conversationId)) {
      if (outgoingAttachments.length > 0) {
        card.remove();
        queryCard.remove();
        $("query").value = query;
        resizeComposer();
        const restored = mergeRestoredAttachments(outgoingAttachments, state.attachments);
        if (restored !== state.attachments) {
          state.attachments = restored;
          renderAttachments();
        }
        announce("当前回合仍在处理中；附件请等它结束后再发送。", true);
        syncComposer();
        return;
      }
      card.remove();
      queryCard.remove();
      await queueFollowUp(conversationId, query);
      syncComposer();
      return;
    }
    liveView.conversationId = conversationId;
    if (state.liveViews && typeof state.liveViews.set === "function") {
      state.liveViews.delete(turnId);
      state.liveViews.set(conversationId, liveView);
    }
    state.streams.set(conversationId, { stop: stopTurn });
    streamRegistered = true;
    syncComposer();
    const preparedAttachments = await attachmentRequest;
    if (!preparedAttachments.ok) throw new Error(preparedAttachments.error);
    const response = await fetch("/api/main-agent/stream", {
      method: "POST",
      headers,
      body: JSON.stringify({
        text: query,
        turnId,
        conversationId,
        ...(turnModel ? { model: turnModel } : {}),
        ...(turnEffort ? { effort: turnEffort } : {}),
        ...(preparedAttachments.attachments.length === 0 ? {} : { attachments: preparedAttachments.attachments }),
      }),
      signal: controller.signal,
    });
    if (!response.ok || !response.body) { const detail = await response.json().catch(() => ({})); throw new Error(detail.error || `请求失败：${response.status}`); }
    const reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = "";
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      armStallTimer();
      buffer += decoder.decode(value, { stream: true });
      // SSE frames are separated by a blank line; a partial frame stays buffered.
      // SSE 帧以空行分隔；不完整的帧留在缓冲区等待后续数据。
      let split;
      while ((split = buffer.indexOf(String.fromCharCode(10, 10))) >= 0) {
        const frame = buffer.slice(0, split); buffer = buffer.slice(split + 2);
        const event = /^event: (.+)$/m.exec(frame)?.[1]; const data = /^data: (.+)$/m.exec(frame)?.[1];
        if (!event || !data) continue;
        const payload = JSON.parse(data);
        if (event === "delta") { revealResponse(); reply += payload.delta; if (replyFrame === null) replyFrame = requestAnimationFrame(flushReplyFrame); }
        else if (event === "tool") { noteTool(payload); }
        else if (event === "queued") {
          // The server is waiting for a capacity slot; this is progress, not a
          // stall, and the owner should see why nothing is streaming yet.
          // 服务端在等容量槽位；这是进展而不是停滞，所有者应看到为什么还没有流式输出。
          armStallTimer();
          if (pendingDetail) pendingDetail.textContent = `正在等待空闲的云舟槽位（上限 ${payload.limit ?? "?"}）…`;
        }
        else if (event === "queued-input") {
          // A late send raced an already-running turn. It was queued into that
          // turn; this stream carries no assistant reply and is not a failure.
          // 迟到的发送撞上了正在运行的回合，已排入该回合；此流不会返回回复，也不是失败。
          queuedInput = queuedInputFromStreamEvent(event, payload, queuedInput);
          armStallTimer();
        }
        else if (event === "done") {
          queuedInput = queuedInputFromStreamEvent(event, payload, queuedInput);
          result = payload;
          if (payload.stopped === true) stoppedByOwner = true;
          for (const report of payload.attachmentReports ?? []) {
            if (report.truncated) announce(t("attachment-truncated").replace("{name}", report.name).replace("{characters}", String(report.characters)));
          }
        }
        else if (event === "failed") {
          failure = payload.error || "云舟调用失败。";
          failureSummary = payload.errorSummary || "";
          failureGuidance = payload.errorGuidance || "";
          failureCancelled = payload.errorCancelled === true || cancellationText(failure);
          throw new Error(failure);
        }
      }
    }
    if (!result && queuedInput === null && !stoppedByOwner) throw new Error("连接在回复完成前中断。");
    if (stoppedByOwner) throw Object.assign(new Error("stopped"), { name: "AbortError" });
    cancelReplyFrame();
    state.drafts.delete(conversationId);
    if (queuedInput !== null) {
      revealResponse();
      target.classList.remove("is-streaming");
      target.parentElement?.querySelector("[data-response-error]")?.remove();
      target.hidden = false;
      target.innerHTML = `<span class="response-fallback">${escape("已排入当前回合；下一次模型调用前会看到。")}</span>`;
      if (liveStatus) { liveStatus.textContent = "已排队"; liveStatus.className = "log-badge log-badge--info"; }
      card.dataset.logStatus = "queued";
      stillOurs = ownedSelection();
      if (stillOurs) {
        state.composingNew = false;
        state.newConversationId = null;
        state.selectedId = conversationId;
        state.drafts.delete(conversationId);
        localStorage.setItem("clone-ai:selected-session", conversationId);
      }
      announce("已排入当前回合；下一次模型调用前会看到。");
    } else {
      // Render the finished reply once more so the final Markdown (including any
      // fence or table completed by the last tokens) is exact; partial frames use
      // the same safe pass through streamingRichText.
      // 回复完成后用最终文本再渲染一次，确保最后 token 补齐的围栏或表格精确成形；流式帧
      // 已通过 streamingRichText 走同一套安全渲染。
      const firstRun = result.newRuns?.[0];
      revealResponse();
      target.classList.remove("is-streaming");
      target.parentElement?.querySelector("[data-response-error]")?.remove();
      // Add the settled card only after its state is known. A transient error
      // or empty return must not leave a permanent composer inside the chat.
      // 状态确定后才显示最终卡片；异常或空返回绝不会在聊天里留下永久占位。
      target.hidden = false;
      target.innerHTML = reply.trim().length > 0
        ? richText(reply)
        : `<span class="response-fallback">${escape(t(firstRun ? "empty-model-reply-with-run" : "empty-model-reply"))}</span>`;
      if (liveStatus) { liveStatus.textContent = "完成"; liveStatus.className = "log-badge log-badge--ok"; }
      card.dataset.logStatus = "completed";
      // The turn lands in the conversation it was sent from; a plan it proposed
      // becomes a task under that conversation in the sidebar. A background
      // completion must not steal the conversation the owner is reading.
      // 回合落在它被发出的对话里；它提案的计划成为该对话下的侧栏任务。后台完成不得夺走所有者在
      // 读的对话。
      stillOurs = ownedSelection();
      if (stillOurs) {
        state.composingNew = false;
        state.newConversationId = null;
        state.selectedId = conversationId;
        state.drafts.delete(conversationId);
        localStorage.setItem("clone-ai:selected-session", conversationId);
      }
      if (firstRun) state.scrollPositions.set(firstRun.id, { top: 0, anchor: "bottom" });
      announce(firstRun ? "云舟已提交计划，正在推进。" : "云舟已回复（未创建任务）。");
    }
  } catch (error) {
    cancelReplyFrame();
    failed = true;
    failure = error instanceof Error && error.name === "AbortError"
      ? stoppedByOwner ? t("turn-stopped") : "云舟在 3 分钟内没有返回任何内容，已停止等待。"
      : error instanceof Error ? error.message : String(error);
    const cancelled = stoppedByOwner || failureCancelled || cancellationText(failure);
    // The typed text is restored so a failed send never loses what was written.
    // 恢复已输入的文本，使一次失败的发送绝不丢失所写内容。
    if (!reply) {
      revealResponse();
      target.classList.remove("is-streaming");
      target.hidden = true;
      target.innerHTML = "";
      if (cancelled) {
        target.insertAdjacentHTML("afterend", `<p class="log-paused response-paused" data-response-error>${escape(pausedTurnNotice())}</p>`);
      } else if (failureSummary) {
        // The server sends the owner-facing summary with the failure; the raw
        // error stays available for diagnosis. Without a summary, keep the old
        // interrupted card.
        // 服务端随失败发送所有者可读的摘要；原始错误仍可用于诊断。没有摘要时保留旧的
        // 中断卡片。
        target.insertAdjacentHTML("afterend", `<div class="log-error" data-response-error><b>错误</b><p>${escape(failureSummary)}</p>${failureGuidance ? `<p class="log-error-guidance">下一步：${escape(failureGuidance)}</p>` : ""}<details class="log-detail"><summary>原始错误</summary><pre>${escape(failure)}</pre></details></div>`);
      } else {
        target.insertAdjacentHTML("afterend", `<div class="response-error" data-response-error>${escape(t("response-interrupted-detail").replace("{message}", failure))}</div>`);
      }
      if (liveStatus) {
        liveStatus.textContent = cancelled ? t("paused") : "失败";
        liveStatus.className = cancelled ? "log-badge log-badge--mute" : "log-badge log-badge--bad";
      }
      card.dataset.logStatus = cancelled ? "cancelled" : "failed";
      // Restore into the composer only if the owner is still looking at this
      // conversation; otherwise keep the text as that task's draft.
      // 只有所有者仍看着这个对话时才把文本还回输入框；否则把它留作该任务的草稿。
      if (ownedSelection()) {
        $("query").value = query;
        resizeComposer();
        // A failed send must not also cost the owner the files they chose. Keep any
        // files attached during the failed turn and put the originals first, up
        // to the same attachment cap; the rest stay on the card's preview
        // and are released when it is replaced.
        // 发送失败不应连所有者选好的文件一起丢掉。保留失败回合期间新加的附件，把原附件放在
        // 前面，仍受附件上限约束；未恢复的条目留在卡片的预览里，卡片被替换时释放。
        const merged = mergeRestoredAttachments(outgoingAttachments, state.attachments);
        if (merged !== state.attachments) {
          state.attachments = merged;
          renderAttachments();
        }
      } else {
        state.drafts.set(conversationId, query);
      }
    } else {
      revealResponse();
      target.classList.remove("is-streaming");
      target.innerHTML = richText(reply);
      if (cancelled) {
        target.insertAdjacentHTML("afterend", `<p class="log-paused response-paused" data-response-error>${escape(pausedTurnNotice())}</p>`);
        if (liveStatus) { liveStatus.textContent = t("paused"); liveStatus.className = "log-badge log-badge--mute"; }
        card.dataset.logStatus = "cancelled";
      }
    }
    announce(cancelled ? pausedTurnNotice() : (failureSummary || failure), !cancelled);
  } finally {
    cancelReplyFrame();
    if (streamRegistered) state.streams.delete(conversationId);
    if (typeof unregisterLiveView === "function") unregisterLiveView(liveView);
    syncComposer();
    void loadContextLedger({ force: true });
    if (stallTimer !== null) clearTimeout(stallTimer);
    if (pendingTimer !== null) clearInterval(pendingTimer);
    target.removeAttribute("data-streaming");
    target.classList.remove("is-streaming");
    $("conversation").removeAttribute("aria-busy");
  }
  if (failed) {
    await api("/api/main-agent/interruptions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ turnId, text: query, error: failure, startedAt: turnStartedAt, conversationId }),
    }).catch(() => undefined);
    // A failed first send keeps its error card: refreshing would render the
    // welcome screen over it. Existing conversations can refresh normally.
    // 新任务首次发送失败时保留错误卡：刷新会用欢迎页盖掉它。已有对话可以正常刷新。
    if (!(wasComposing && !reply)) await refresh({ preserveScroll: true, scrollToBottom: true }).catch(() => undefined);
    releaseReplacedAttachmentPreviews(card, outgoingAttachments);
  }
  if (!failed) {
    // The stream is deleted in `finally`, so this refresh now actually runs;
    // before, the guard skipped it and the heavy rebuild landed on the next
    // three-second tick, possibly under the owner's next click.
    // 流在 `finally` 里删除，因此这次刷新现在真正执行；此前守卫会跳过它，繁重的重建落到
    // 下一个三秒 tick，可能正好压在所有者的下一次点击之下。
    await refresh({ preserveScroll: false, scrollToBottom: stillOurs }).catch(() => undefined);
    releaseReplacedAttachmentPreviews(card, outgoingAttachments);
  }
}

async function answerOwnerQuestion(id, answer) {
  const card = document.querySelector(`[data-question="${CSS.escape(id)}"]`);
  for (const button of card?.querySelectorAll("button") ?? []) button.disabled = true;
  try {
    await api(`/api/questions/${encodeURIComponent(id)}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(answer),
    });
    announce("已发送选择，clone-ai 继续处理。");
    await refresh({ preserveScroll: true });
  } catch (error) {
    for (const button of card?.querySelectorAll("button") ?? []) button.disabled = false;
    announce(error.message, true);
  }
}
async function approve(id, explicitStepId) {
  const buttons = [...document.querySelectorAll(`[data-approve="${CSS.escape(id)}"]`)];
  const stepId = explicitStepId || buttons.find((item) => item.dataset.stepId)?.dataset.stepId;
  for (const button of buttons) button.disabled = true;
  try {
    const result = await api(`/api/runs/${encodeURIComponent(id)}/approve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(stepId ? { stepId } : {}),
    });
    await refresh({ preserveScroll: true, scrollToBottom: true });
    announce(result.status === "completed" ? "已完成并验证结果。" : "已记录确认，继续处理中。" );
  } catch (error) {
    for (const button of buttons) button.disabled = false;
    announce(error.message, true);
  }
}
async function reject(id) { const button = document.querySelector(`[data-reject="${CSS.escape(id)}"]`); if (button) button.disabled = true; try { await api(`/api/runs/${encodeURIComponent(id)}/reject`, { method: "POST" }); await refresh({ preserveScroll: true, scrollToBottom: true }); announce("已拒绝这次外部动作。"); } catch (error) { if (button) button.disabled = false; announce(error.message, true); } }
async function reviewResult(id, decision) { const message = decision === "accept" ? t("review-accept-confirm") : t("review-reject-confirm"); if (!(await confirmDialog(message, t("confirm")))) return; try { const result = await api(`/api/runs/${encodeURIComponent(id)}/review`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision }) }); await refresh({ preserveScroll: true, scrollToBottom: true }); announce(result.status === "waiting_review" ? t("status-review") : t("review-saved")); } catch (error) { announce(error.message, true); } }
function syncComposerOffset() {
  const wrap = document.querySelector(".composer-wrap");
  const workspace = document.querySelector(".workspace");
  if (!(wrap instanceof HTMLElement) || !(workspace instanceof HTMLElement)) return;
  workspace.style.setProperty("--composer-offset", `${Math.ceil(wrap.getBoundingClientRect().height)}px`);
}
function resizeComposer() {
  const input = $("query");
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 132)}px`;
  syncComposerOffset();
  syncComposerSendState();
}
if (typeof ResizeObserver === "function") {
  const composerWrap = document.querySelector(".composer-wrap");
  if (composerWrap instanceof HTMLElement) new ResizeObserver(syncComposerOffset).observe(composerWrap);
  const conversationViewport = $("conversation");
  const conversationInner = $("conversation-inner");
  if (conversationViewport instanceof HTMLElement) {
    const conversationResize = new ResizeObserver(() => keepConversationBottomOnResize(conversationViewport));
    conversationResize.observe(conversationViewport);
    if (conversationInner instanceof HTMLElement) conversationResize.observe(conversationInner);
  }
}
window.addEventListener("resize", syncComposerOffset);
function renderScheduleOptions() { const kind = $("schedule-kind").value; const options = $("schedule-options"); $("schedule-time").hidden = kind === "interval"; $("schedule-time").required = kind !== "interval"; if (kind === "interval") { options.innerHTML = `<label>每隔</label><input id="schedule-interval-value" type="number" min="1" max="10080" value="30" aria-label="间隔时长"/><select id="schedule-interval-unit" aria-label="间隔单位"><option value="1">分钟</option><option value="60">小时</option></select><span class="schedule-cron-help">按固定间隔触发，例如每隔 5 分钟；首次触发要等一个间隔，客户端关闭期间错过的不会补跑。</span>`; return; } if (kind === "weekly") { options.innerHTML = `<label>在这些日子执行：</label>${["日", "一", "二", "三", "四", "五", "六"].map((day, index) => `<label><input type="checkbox" name="schedule-weekday" value="${index}" ${index === 1 ? "checked" : ""}/>周${day}</label>`).join("")}`; return; } if (kind === "monthly") { options.innerHTML = `<label>每月 <input id="schedule-day" type="number" min="1" max="31" value="1"/> 日</label>`; return; } if (kind === "yearly") { options.innerHTML = `<label>每年 <select id="schedule-month">${Array.from({ length: 12 }, (_, index) => `<option value="${index + 1}">${index + 1} 月</option>`).join("")}</select><input id="schedule-day" type="number" min="1" max="31" value="1"/> 日</label>`; return; } options.innerHTML = `<span class="schedule-cron-help">每天在所选时间触发；如果客户端稍后启动，当天会补触发一次。</span>`; }
function openSchedules() {
  // Opening schedules from inside settings switches pages instead of stacking
  // two full-page modals; close settings before claiming the return focus.
  // 从设置页打开定时任务时切换页面而不是叠两层整页模态框；先关闭设置再记录返回焦点。
  if ($("settings-modal")?.getAttribute("aria-hidden") === "false") closeSettings();
  if ($("workbench-modal")?.getAttribute("aria-hidden") === "false") closeWorkbench();
  if (voiceInput.state !== "idle") cancelVoiceInput({ restore: true });
  const previous = document.activeElement;
  if (previous instanceof HTMLElement) state.schedulesReturnFocus = previous;
  notifyDesktopNavigation("schedules");
  $("schedule-modal").setAttribute("aria-hidden", "false");
  setModalInert(true);
  if (typeof refreshSidebarNav === "function") refreshSidebarNav();
  renderScheduleOptions();
  $("schedule-query").focus();
}
function focusComposerIfVisible() {
  setTimeout(() => {
    const settingsOpen = $("settings-modal").getAttribute("aria-hidden") === "false";
    const schedulesOpen = $("schedule-modal").getAttribute("aria-hidden") === "false";
    if (!settingsOpen && !schedulesOpen && !state.commandPaletteOpen && !document.body.classList.contains("sidebar-open")) $("query").focus();
  }, 40);
}
function closeSchedules() {
  if ($("schedule-modal").getAttribute("aria-hidden") === "true") return;
  $("schedule-modal").setAttribute("aria-hidden", "true");
  const previous = state.schedulesReturnFocus;
  state.schedulesReturnFocus = null;
  setModalInert(false);
  notifyDesktopNavigation("conversation");
  if (previous instanceof HTMLElement && document.contains(previous) && previous.closest("[inert]") === null) previous.focus();
  else focusComposerIfVisible();
}
function selectSettingsSection(section, forceReset = false, options = {}) {
  const content = document.querySelector(".settings-content");
  const previous = state.settingsSection;
  const changed = forceReset || previous !== section;
  // Each panel keeps its own scroll position, so moving between tabs does not
  // throw away where the owner was reading.
  // 每个分区记住自己的滚动位置，切换标签不会把所有者正在读的位置丢掉。
  state.settingsScroll = state.settingsScroll || new Map();
  if (changed && content && previous !== undefined) state.settingsScroll.set(previous, content.scrollTop);
  state.settingsSection = section;
  // Saving the context-window form returns to the section the owner came
  // from, so the shortcut from Settings → Agent lands back on the updated
  // effective-window badge instead of stranding them on the detail panel.
  // 保存上下文窗口表单后回到所有者进入「上下文」前所在的分区：从「设置 → Agent」
  // 的入口进来，保存后回到已更新的生效窗口徽标，而不是停在明细面板上。
  if (section === "context") {
    if (changed && previous !== undefined && previous !== "context") state.settingsReturnSection = previous;
  } else {
    state.settingsReturnSection = null;
  }
  document.querySelectorAll("[data-settings-section]").forEach((button) => {
    const active = button.dataset.settingsSection === section;
    button.setAttribute("aria-selected", String(active));
    button.setAttribute("aria-current", String(active));
    button.tabIndex = active ? 0 : -1;
  });
  document.querySelectorAll("[data-settings-panel]").forEach((panel) => {
    const active = panel.dataset.settingsPanel === section;
    panel.hidden = !active;
    panel.classList.toggle("is-active", active);
    panel.setAttribute("aria-hidden", String(!active));
  });
  if (content) {
    content.scrollTop = changed ? (state.settingsScroll.get(section) ?? 0) : content.scrollTop;
    const panel = document.querySelector(`[data-settings-panel="${section}"]`);
    if (changed && panel && options.animate !== false) {
      panel.classList.remove("is-entering");
      void panel.offsetWidth;
      panel.classList.add("is-entering");
    }
  }
  notifyDesktopNavigation(section === "agents" ? "agents" : section === "memory" ? "memory" : "settings");
  if (section === "agents" && !state.gatewayLoading) void refreshGateways();
  if (section === "context") {
    renderContextWindowSettings();
    void loadModelOptions({ force: true }).then(() => renderContextWindowSettings());
    if (!state.gatewayLoading) void refreshGateways();
  }
  if (section === "models") {
    renderModelsPage();
    void loadModelAccounts({ force: true });
    if (!state.gatewayLoading) void refreshGateways();
  }
  if (section === "tools") {
    void refreshToolsCatalog();
    void loadEmailConnector();
  }
  if (section === "safety" && state.authority === null && !state.authorityLoading) void refreshAuthority();
  const selectedTab = document.querySelector(`[data-settings-section="${CSS.escape(section)}"]`);
  if (selectedTab instanceof HTMLElement && $("settings-modal")?.getAttribute("aria-hidden") === "false" && !selectedTab.contains(document.activeElement)) selectedTab.focus();
}
function settingsTabs() { return [...document.querySelectorAll("[data-settings-section]")]; }

function moveSettingsFocus(direction) {
  const tabs = settingsTabs();
  if (tabs.length === 0) return;
  const current = tabs.findIndex((tab) => tab.dataset.settingsSection === state.settingsSection);
  const next = direction === "home" ? 0 : direction === "end" ? tabs.length - 1 : (current + (direction === "next" ? 1 : -1) + tabs.length) % tabs.length;
  const target = tabs[next];
  if (target === undefined) return;
  selectSettingsSection(target.dataset.settingsSection);
  target.focus();
}

let workbenchFileTimer = null;

function workbenchTabButton(tab) {
  return $("workbench-dev")?.querySelector(`[data-workbench-dev-tab="${tab}"]`) ?? null;
}

function setWorkbenchOpen(open) {
  if (state.workbenchOpen === open) return;
  state.workbenchOpen = open;
  document.body.classList.toggle("workbench-dev-open", open);
  const panel = $("workbench-dev");
  if (panel instanceof HTMLElement) panel.hidden = !open;
  const backdrop = $("workbench-dev-backdrop");
  if (backdrop instanceof HTMLElement) backdrop.hidden = !open;
  const toggle = $("workbench-dev-toggle");
  if (toggle instanceof HTMLElement) {
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-label", open ? "关闭工作台" : "打开工作台");
    toggle.setAttribute("title", open ? "关闭工作台" : "打开文件与轨迹工作台");
  }
  if (open) {
    selectWorkbenchTab(state.workbenchTab);
    const tab = workbenchTabButton(state.workbenchTab);
    if (tab instanceof HTMLElement) tab.focus();
  } else if (toggle instanceof HTMLElement) {
    toggle.focus();
  }
}

function selectWorkbenchTab(tab) {
  const next = ["files", "trace", "commands"].includes(tab) ? tab : "files";
  state.workbenchTab = next;
  for (const button of $("workbench-dev")?.querySelectorAll("[data-workbench-dev-tab]") ?? []) {
    const selected = button.dataset.workbenchDevTab === next;
    button.setAttribute("aria-selected", String(selected));
    button.setAttribute("tabindex", selected ? "0" : "-1");
  }
  for (const panel of $("workbench-dev")?.querySelectorAll("[data-workbench-dev-panel]") ?? []) {
    panel.hidden = panel.dataset.workbenchDevPanel !== next;
  }
  if (next === "files" && !state.workbenchFilesLoaded) void loadWorkbenchFiles();
  if (next === "trace") void loadWorkbenchTrace();
  if (next === "commands") void loadWorkbenchCommands();
}

async function loadWorkbenchFiles(query = state.workbenchFileQuery) {
  const list = $("workbench-file-list");
  if (list instanceof HTMLElement && !state.workbenchFilesLoaded) list.innerHTML = `<p class="workbench-empty">${escape(t("workbench-files-loading"))}</p>`;
  try {
    const suffix = typeof query === "string" && query.trim().length > 0 ? `?q=${encodeURIComponent(query.trim())}` : "";
    const result = await api(`/api/mentions${suffix}`);
    state.workbenchFiles = Array.isArray(result?.mentions) ? result.mentions : [];
    state.workbenchRoots = Array.isArray(result?.roots) ? result.roots : [];
    state.workbenchFilesLoaded = true;
    renderWorkbenchFiles();
  } catch (error) {
    if (list instanceof HTMLElement) list.innerHTML = `<p class="workbench-empty">${escape(error instanceof Error ? error.message : t("workbench-files-error"))}</p>`;
  }
}

function renderWorkbenchFiles() {
  const list = $("workbench-file-list");
  if (!(list instanceof HTMLElement)) return;
  if (state.workbenchFiles.length === 0) {
    list.innerHTML = `<p class="workbench-empty">${escape(t("workbench-files-empty"))}</p>`;
    return;
  }
  const groups = new Map();
  state.workbenchFiles.forEach((item, index) => {
    const key = String(item.root || "");
    if (!groups.has(key)) {
      groups.set(key, { key, workspace: item.rootNote === "workspace", label: workbenchRootLabel(item), items: [] });
    }
    groups.get(key).items.push({ item, index });
  });
  const ordered = [...groups.values()].sort((left, right) => Number(right.workspace) - Number(left.workspace));
  list.innerHTML = ordered.map((group) => `<div class="workbench-file-group" data-workbench-group="${escape(group.key)}"><div class="workbench-group-label">${escape(group.label)}</div>${group.items.map(({ item, index }) => {
    const path = String(item.path || "");
    const slash = path.lastIndexOf("/");
    const basename = slash >= 0 ? path.slice(slash + 1) : path;
    const directory = slash >= 0 ? path.slice(0, slash + 1) : "";
    return `<button class="workbench-item" type="button" data-workbench-file="${index}" data-workbench-path="${escape(path)}" title="${escape(path)}"><span class="workbench-file-icon" aria-hidden="true">${workbenchFileIcon(basename)}</span><span class="workbench-item-text"><b>${escape(basename)}</b>${directory ? `<small>${escape(directory)}</small>` : ""}</span></button>`;
  }).join("")}</div>`).join("");
}

function workbenchRootLabel(item) {
  const note = String(item.rootNote || "");
  if (note === "workspace") return t("workbench-group-workspace");
  const learned = /^learned folder,\s*(\d+)\s+request\(s\)$/.exec(note);
  if (learned) return t("workbench-group-learned").replace("{count}", learned[1]);
  if (note.length > 0) return note;
  return t("workbench-group-other");
}

function workbenchFileIcon(name) {
  const extension = String(name).includes(".") ? String(name).split(".").pop().toLowerCase() : "";
  if (["ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "rb", "go", "rs", "java", "kt", "swift", "c", "h", "cpp", "hpp", "cs", "php", "sh", "bash", "zsh", "sql", "css", "scss", "less", "html", "vue", "svelte"].includes(extension)) {
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 8-4 4 4 4M15 8l4 4-4 4M13.5 6l-3 12"/></svg>`;
  }
  if (["md", "mdx", "markdown", "txt", "rst", "adoc", "doc", "docx", "pdf"].includes(extension)) {
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4M9 12h6M9 16h4"/></svg>`;
  }
  if (["json", "jsonl", "yaml", "yml", "toml", "csv", "tsv", "xml", "ini", "cfg", "conf", "env"].includes(extension)) {
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10"/></svg>`;
  }
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "ico", "bmp", "tiff", "heic"].includes(extension)) {
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m21 15-5-5L5 20"/></svg>`;
  }
  if (["zip", "gz", "tgz", "tar", "rar", "7z"].includes(extension)) {
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"/><path d="M10 11h4M10 15h4"/></svg>`;
  }
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4"/></svg>`;
}

let activeWorkbenchFile;
async function openWorkbenchFile(index) {
  const item = state.workbenchFiles[index];
  const list = $("workbench-file-list");
  const viewer = $("workbench-file-viewer");
  const content = $("workbench-file-content");
  if (item === undefined || !(list instanceof HTMLElement) || !(viewer instanceof HTMLElement) || !(content instanceof HTMLElement)) return;
  activeWorkbenchFile = item;
  list.hidden = true;
  viewer.hidden = false;
  const relativePath = String(item.path || "");
  const slash = relativePath.lastIndexOf("/");
  const basename = slash >= 0 ? relativePath.slice(slash + 1) : relativePath;
  const name = $("workbench-file-name");
  const meta = $("workbench-file-meta");
  const pathLine = $("workbench-file-path");
  if (name instanceof HTMLElement) { name.textContent = basename; name.title = relativePath; }
  if (pathLine instanceof HTMLElement) { pathLine.textContent = relativePath; pathLine.title = String(item.value ?? relativePath); }
  if (meta instanceof HTMLElement) meta.textContent = "";
  content.textContent = t("workbench-file-loading");
  content.dataset.state = "loading";
  try {
    const snapshot = await api(`/api/mentions/snapshot?root=${encodeURIComponent(item.root)}&path=${encodeURIComponent(item.path)}`);
    if (activeWorkbenchFile !== item) return;
    content.textContent = snapshot.text;
    content.dataset.state = "ready";
    if (meta instanceof HTMLElement) meta.textContent = `${formatBytes(snapshot.bytes)}${snapshot.truncated === true ? ` · ${t("workbench-file-truncated")}` : ""}`;
  } catch (error) {
    if (activeWorkbenchFile !== item) return;
    content.dataset.state = "error";
    const status = Number(error?.status);
    content.textContent = status === 404
      ? t("workbench-file-error-missing")
      : status === 413
        ? t("workbench-file-error-too-large")
        : status === 415
          ? t("workbench-file-error-binary")
          : (error instanceof Error ? error.message : t("workbench-file-error"));
  }
}

function closeWorkbenchFile() {
  activeWorkbenchFile = undefined;
  const list = $("workbench-file-list");
  const viewer = $("workbench-file-viewer");
  if (viewer instanceof HTMLElement) viewer.hidden = true;
  if (list instanceof HTMLElement) list.hidden = false;
}

async function loadWorkbenchCommands() {
  const host = $("workbench-commands");
  if (!(host instanceof HTMLElement)) return;
  host.innerHTML = `<p class="workbench-empty">正在读取命令白名单…</p>`;
  try {
    const result = await api("/api/workbench/commands");
    state.workbenchCommands = Array.isArray(result?.commands) ? result.commands : [];
    renderWorkbenchCommands(result);
  } catch (error) {
    host.innerHTML = `<p class="workbench-empty">${escape(error instanceof Error ? error.message : "读取命令白名单失败。")}</p>`;
  }
}

function renderWorkbenchCommands(result) {
  const host = $("workbench-commands");
  const meta = $("workbench-commands-meta");
  if (!(host instanceof HTMLElement)) return;
  const commands = Array.isArray(result?.commands) ? result.commands : [];
  const recent = Array.isArray(result?.recent) ? result.recent : [];
  if (meta instanceof HTMLElement) {
    meta.textContent = result?.available === true ? `命令白名单（${commands.length}）` : "只读 · 不可用";
  }
  const sections = [];
  if (result?.available === true) {
    if (commands.length === 0) {
      sections.push(`<p class="workbench-empty">命令白名单为空。所有者可以在 agent-exec.json 中添加命令。</p>`);
    } else {
      const rows = commands.map((item, index) => {
        const name = escape(item.name || "");
        const cwd = item.cwd ? `<small>目录：${escape(item.cwd)}</small>` : "";
        return `<li class="workbench-command"><div class="workbench-command-head"><b>${name}</b><button type="button" class="workbench-copy" data-copy-command="${index}" aria-label="复制命令 ${name}">复制</button></div><code>${escape(item.command || "")}</code>${cwd}</li>`;
      }).join("");
      sections.push(`<section class="workbench-section"><h3>白名单命令（只读，不会在此执行）</h3><ul class="workbench-command-list">${rows}</ul></section>`);
    }
  } else {
    sections.push(`<section class="workbench-section"><h3>白名单命令（只读，不会在此执行）</h3><p class="workbench-empty">${escape(result?.reason || "当前没有可读取的命令白名单。")}</p></section>`);
  }
  if (recent.length === 0) {
    sections.push(`<section class="workbench-section"><h3>最近命令活动</h3><p class="workbench-empty">还没有记录到命令或测试工具调用。</p></section>`);
  } else {
    const statusLabels = { running: "运行中", completed: "已完成", failed: "失败" };
    const rows = recent.map((item) => {
      const duration = typeof item.durationMs === "number" ? ` · ${Math.round(item.durationMs)} ms` : "";
      const summary = item.summary ? `<code>${escape(item.summary)}</code>` : "";
      const runId = item.runId ? `Run ${String(item.runId).slice(0, 8)}` : "";
      const at = item.at ? formatWorkbenchTime(item.at) : "";
      return `<li class="workbench-command-activity-item"><b>${escape(item.tool || "")}</b><span>${escape(statusLabels[item.status] || item.status || "")}${escape(duration)}</span>${summary}<small>${escape([runId, at !== "—" ? at : ""].filter(Boolean).join(" · "))}</small></li>`;
    }).join("");
    sections.push(`<section class="workbench-section"><h3>最近命令活动（${recent.length}）</h3><ul class="workbench-command-activity">${rows}</ul></section>`);
  }
  host.innerHTML = sections.join("");
}

async function loadWorkbenchTrace() {
  const host = $("workbench-trace-list");
  if (!(host instanceof HTMLElement)) return;
  host.innerHTML = `<p class="workbench-empty">正在读取最近运行…</p>`;
  try {
    const result = await api("/api/workbench/traces");
    state.workbenchTraces = Array.isArray(result?.runs) ? result.runs : [];
    renderWorkbenchTraceList();
  } catch (error) {
    host.innerHTML = `<p class="workbench-empty">${escape(error instanceof Error ? error.message : "读取运行记录失败。")}</p>`;
  }
}

function renderWorkbenchTraceList() {
  const host = $("workbench-trace-list");
  if (!(host instanceof HTMLElement)) return;
  if (state.workbenchTraces.length === 0) {
    host.innerHTML = `<p class="workbench-empty">还没有运行记录。</p>`;
    return;
  }
  host.innerHTML = state.workbenchTraces.map((run, index) => {
    const status = run.status ? statusMeta(run.status).label : "";
    const updated = formatWorkbenchTime(run.updatedAt);
    return `<button class="workbench-item" type="button" data-workbench-trace="${index}"><span>${escape(run.title || "未命名任务")}</span><small>${escape([status, updated !== "—" ? updated : ""].filter(Boolean).join(" · "))}</small></button>`;
  }).join("");
}

let activeWorkbenchTrace;
let workbenchTraceRequest = 0;
const HIDDEN_WORKBENCH_TRACE_TYPES = new Set([
  "trigger.received", "task.created", "run.created",
  "agent.message_delta", "agent.tool_completed", "agent.tool_started",
  "usage.recorded", "main_agent.prompt_snapshot",
  "main_agent.turn_started", "main_agent.turn_completed",
]);
const WORKBENCH_OUTCOME_ORDER = { video: 0, page: 1, image: 2, document: 3, data: 4, archive: 5, code: 6, other: 7 };

function workbenchOutcomeKind(item) {
  const raw = String(item?.kind || "");
  const extension = String(item?.extension || String(item?.path || "").split(".").pop() || "").toLowerCase();
  if (raw === "code" && ["html", "htm", "xhtml"].includes(extension)) return "page";
  return ["video", "image", "document", "data", "archive", "code"].includes(raw) ? raw : "other";
}

function workbenchTraceSteps(trace) {
  return (Array.isArray(trace) ? trace : [])
    .filter((item) => item && !HIDDEN_WORKBENCH_TRACE_TYPES.has(String(item.type || "")))
    .map((item) => ({
      label: String(item.label || item.type || t("workbench-process-step")),
      detail: String(item.detail || "").replace(/\s+/g, " ").trim().slice(0, 160),
      at: item.at || "",
    }));
}

function renderWorkbenchTraceOutcome(items, run) {
  const host = $("workbench-trace-outcome");
  if (!(host instanceof HTMLElement)) return;
  const rows = (Array.isArray(items) ? items : [])
    .filter((item) => item && item.exists !== false)
    .map((item) => ({ item, kind: workbenchOutcomeKind(item) }))
    .sort((left, right) => (WORKBENCH_OUTCOME_ORDER[left.kind] ?? 9) - (WORKBENCH_OUTCOME_ORDER[right.kind] ?? 9));
  const workspaceButton = `<button type="button" class="workbench-outcome-linkbtn" data-open-local-workspace>${escape(t("workbench-outcome-open-workspace"))}</button>`;
  if (rows.length === 0) {
    const failed = run && (run.status === "failed" || run.status === "cancelled");
    host.innerHTML = `<div class="workbench-outcome-empty"><b>${escape(t(failed ? "workbench-outcome-empty-failed" : "workbench-outcome-empty"))}</b><span>${escape(t("workbench-outcome-empty-hint"))}</span>${workspaceButton}</div>`;
    return;
  }
  const rowMarkup = ({ item, kind }) => {
    const id = String(item.id || "");
    const path = String(item.path || "");
    const basename = path.split("/").filter(Boolean).pop() || path;
    const title = basename || String(item.title || path);
    const titleHint = String(item.title || path);
    const kindLabel = kind === "code" ? t("workbench-outcome-kind-code") : t(`outcome-kind-${kind}`);
    const action = kind === "video" ? t("workbench-outcome-action-video")
      : kind === "page" ? t("workbench-outcome-action-page")
        : kind === "image" ? t("workbench-outcome-action-image")
          : kind === "code" ? t("workbench-outcome-action-code")
            : kind === "document" || kind === "data" ? t("workbench-outcome-action-text")
              : t("workbench-outcome-action-open");
    const primary = kind === "code"
      ? `<button type="button" class="workbench-outcome-btn workbench-outcome-btn--primary" data-outcome-reveal="${escape(id)}">${escape(action)}</button>`
      : `<button type="button" class="workbench-outcome-btn workbench-outcome-btn--primary" data-outcome-open="${escape(id)}">${escape(action)}</button>`;
    return `<div class="workbench-outcome-row" data-outcome-id="${escape(id)}" data-outcome-kind="${escape(kind)}"><span class="workbench-outcome-kind workbench-outcome-kind--${escape(kind)}">${escape(kindLabel)}</span><div class="workbench-outcome-copy"><b title="${escape(titleHint)}">${escape(title)}</b><code title="${escape(path)}">${escape(path)}</code></div><div class="workbench-outcome-actions"><button type="button" class="workbench-outcome-btn" data-outcome-copy="${escape(id)}">${escape(t("workbench-outcome-copy"))}</button>${primary}</div></div>`;
  };
  host.innerHTML = `<div class="workbench-outcome-head"><b>${escape(t("workbench-outcome-heading"))}</b><span>${escape(t("workbench-outcome-count").replace("{count}", String(rows.length)))}</span></div>${rows.map(rowMarkup).join("")}<div class="workbench-outcome-foot">${workspaceButton}</div>`;
}

function renderWorkbenchTraceSteps(steps, trace) {
  const items = $("workbench-trace-items");
  const count = $("workbench-trace-count");
  const label = $("workbench-trace-process-label");
  const rawCount = Array.isArray(trace) ? trace.length : steps.length;
  if (label instanceof HTMLElement) label.textContent = t("workbench-process-title");
  if (count instanceof HTMLElement) count.textContent = rawCount > 0 ? t("workbench-process-count").replace("{count}", String(steps.length)) : "";
  if (!(items instanceof HTMLElement)) return;
  items.innerHTML = steps.length === 0
    ? `<li class="workbench-trace-item"><span>${escape(t("workbench-process-empty"))}</span></li>`
    : steps.map((item) => `<li class="workbench-trace-item"><b>${escape(item.label)}</b>${item.detail ? `<span>${escape(item.detail)}</span>` : ""}<time>${escape(item.at ? formatWorkbenchTime(item.at) : "")}</time></li>`).join("");
}

async function openWorkbenchTrace(index) {
  const run = typeof index === "number" ? state.workbenchTraces[index] : index;
  const list = $("workbench-trace-list");
  const viewer = $("workbench-trace-viewer");
  const items = $("workbench-trace-items");
  const outcome = $("workbench-trace-outcome");
  if (run === undefined || !(list instanceof HTMLElement) || !(viewer instanceof HTMLElement) || !(items instanceof HTMLElement) || !(outcome instanceof HTMLElement)) return;
  const selection = { ...run };
  activeWorkbenchTrace = selection;
  const request = ++workbenchTraceRequest;
  list.hidden = true;
  viewer.hidden = false;
  const process = $("workbench-trace-process");
  if (process instanceof HTMLDetailsElement) process.open = false;
  outcome.innerHTML = `<p class="workbench-empty">${escape(t("workbench-outcome-loading"))}</p>`;
  items.innerHTML = `<li class="workbench-trace-item"><span>${escape(t("workbench-trace-loading"))}</span></li>`;
  const title = $("workbench-trace-title");
  const meta = $("workbench-trace-meta");
  if (title instanceof HTMLElement) { title.textContent = run.title || run.runId; title.title = run.title || run.runId; }
  if (meta instanceof HTMLElement) meta.textContent = run.status ? statusMeta(run.status).label : "";
  try {
    const [result, workbench] = await Promise.all([
      api(`/api/runs/${encodeURIComponent(run.runId)}/trace`),
      api("/api/workbench?limit=200").catch(() => state.workbench),
    ]);
    if (activeWorkbenchTrace !== selection || request !== workbenchTraceRequest) return;
    if (workbench !== null && typeof workbench === "object") state.workbench = workbench;
    const deliverables = Array.isArray(workbench?.deliverables?.items) ? workbench.deliverables.items : [];
    const forRun = deliverables.filter((item) => item && (item.runId === run.runId || (Array.isArray(item.runIds) && item.runIds.includes(run.runId))));
    renderWorkbenchTraceOutcome(forRun, selection);
    const trace = Array.isArray(result?.items) ? result.items : [];
    renderWorkbenchTraceSteps(workbenchTraceSteps(trace), trace);
  } catch (error) {
    if (activeWorkbenchTrace !== selection || request !== workbenchTraceRequest) return;
    outcome.innerHTML = `<p class="workbench-empty">${escape(t("workbench-outcome-unavailable"))}</p>`;
    items.innerHTML = `<li class="workbench-trace-item"><span>${escape(error instanceof Error ? error.message : t("workbench-trace-error"))}</span></li>`;
  }
}

async function openLocalWorkspace() {
  let root = (Array.isArray(state.workbenchRoots) ? state.workbenchRoots : []).find((item) => item && item.note === "workspace")?.path;
  if (root === undefined || root.length === 0) {
    try {
      const result = await api("/api/mentions");
      state.workbenchRoots = Array.isArray(result?.roots) ? result.roots : [];
      root = state.workbenchRoots.find((item) => item && item.note === "workspace")?.path;
    } catch {
      root = undefined;
    }
  }
  if (typeof root !== "string" || root.length === 0) {
    announce(t("local-request-failed"), true);
    return;
  }
  if (typeof window.CloneNative?.revealInFinder === "function") {
    window.CloneNative.revealInFinder(root);
    return;
  }
  void copyText(root, t("workbench-outcome-workspace-copied"));
}

function closeWorkbenchTrace() {
  activeWorkbenchTrace = undefined;
  workbenchTraceRequest += 1;
  const list = $("workbench-trace-list");
  const viewer = $("workbench-trace-viewer");
  const outcome = $("workbench-trace-outcome");
  const items = $("workbench-trace-items");
  if (outcome instanceof HTMLElement) outcome.innerHTML = "";
  if (items instanceof HTMLElement) items.innerHTML = "";
  if (viewer instanceof HTMLElement) viewer.hidden = true;
  if (list instanceof HTMLElement) list.hidden = false;
}

function openSettings() {
  if ($("schedule-modal")?.getAttribute("aria-hidden") === "false") closeSchedules();
  if ($("workbench-modal")?.getAttribute("aria-hidden") === "false") closeWorkbench();
  if (voiceInput.state !== "idle") cancelVoiceInput({ restore: true });
  const previous = document.activeElement;
  if (previous instanceof HTMLElement) state.settingsReturnFocus = previous;
  if (!state.settingsSection || $(`settings-tab-${state.settingsSection}`)?.hidden === true) state.settingsSection = "agents";
  selectSettingsSection(state.settingsSection);
  $("settings-modal").setAttribute("aria-hidden", "false");
  setModalInert(true);
  if (typeof refreshSidebarNav === "function") refreshSidebarNav();
  const dialog = document.querySelector(".settings-dialog");
  const activeTab = [...document.querySelectorAll("[data-settings-section]")]
    .find((button) => button.dataset.settingsSection === state.settingsSection);
  const target = activeTab instanceof HTMLElement ? activeTab : focusableElements(dialog)[0];
  target?.focus();
}
function closeSettings() {
  if ($("settings-modal").getAttribute("aria-hidden") === "true") return;
  $("settings-modal").setAttribute("aria-hidden", "true");
  const previous = state.settingsReturnFocus;
  state.settingsReturnFocus = null;
  state.settingsReturnSection = null;
  setModalInert(false);
  notifyDesktopNavigation("conversation");
  if (previous instanceof HTMLElement && document.contains(previous) && previous.closest("[inert]") === null) previous.focus();
  else focusComposerIfVisible();
}
async function createSchedule(query) { const button = $("schedule-create"); const kind = $("schedule-kind").value; const body = { query, kind, time: $("schedule-time").value }; if (kind === "weekly") body.weekdays = [...document.querySelectorAll('input[name="schedule-weekday"]:checked')].map((input) => Number(input.value)); if (kind === "monthly" || kind === "yearly") body.dayOfMonth = Number($("schedule-day").value); if (kind === "yearly") body.month = Number($("schedule-month").value); if (kind === "interval") body.intervalMinutes = Math.max(1, Math.floor(Number($("schedule-interval-value").value) || 0)) * Number($("schedule-interval-unit").value); button.disabled = true; try { await api("/api/schedules", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); $("schedule-query").value = ""; await refresh(); announce("定时任务已保存到本地运行时。"); } catch (error) { announce(error.message, true); } finally { button.disabled = false; } }
async function setScheduleEnabled(id, enabled) { try { await api(`/api/schedules/${encodeURIComponent(id)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled }) }); await refresh(); announce(enabled ? "定时任务已启用。" : "定时任务已暂停。"); } catch (error) { announce(error.message, true); } }
async function resolveScheduleOccurrence(id, resolution) { const message = resolution === "retry" ? t("schedule-retry-confirm") : t("schedule-dismiss-confirm"); if (!(await confirmDialog(message, t("confirm")))) return; try { await api(`/api/schedules/occurrences/${encodeURIComponent(id)}/resolve`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ resolution }) }); await refresh(); announce(t("schedule-resolved")); } catch (error) { announce(error.message, true); } }
async function resolveReportDelivery(day, resolution) { const message = resolution === "retry" ? t("report-retry-confirm") : t("report-dismiss-confirm"); if (!(await confirmDialog(message, t("confirm")))) return; try { await api(`/api/reporting/deliveries/${encodeURIComponent(day)}/resolve`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ resolution, confirmChecked: true }) }); await refresh(); announce(t("schedule-resolved")); } catch (error) { await refresh(); announce(error.message, true); } }
async function searchMemories(query) { try { const result = await api(`/api/memory/governed/recall?q=${encodeURIComponent(query)}`); renderMemorySearch(result.matches || []); } catch (error) { announce(error.message, true); } }
function confirmDialog(message, okLabel) {
  return new Promise((resolve) => {
    const modal = $("confirm-modal");
    const ok = $("confirm-ok");
    const cancel = $("confirm-cancel");
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    $("confirm-message").textContent = message;
    ok.textContent = okLabel || "确认";
    modal.setAttribute("aria-hidden", "false");
    setModalInert(true);
    const done = (result) => {
      modal.setAttribute("aria-hidden", "true");
      setModalInert(false);
      document.removeEventListener("keydown", onKeydown, true);
      ok.onclick = cancel.onclick = modal.onclick = null;
      if (previous instanceof HTMLElement && document.contains(previous)) previous.focus();
      resolve(result);
    };
    const onKeydown = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        done(false);
        return;
      }
      trapTabKey(event, modal);
    };
    ok.onclick = () => done(true);
    cancel.onclick = () => done(false);
    modal.onclick = (event) => { if (event.target === modal) done(false); };
    document.addEventListener("keydown", onKeydown, true);
    cancel.focus();
  });
}
function validateSessionTitleInput(raw) {
  const title = String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!title) return { error: t("session-title-empty") };
  if (Array.from(title).length > 80) return { error: t("session-title-too-long") };
  return { title };
}
function sessionById(id) {
  return (state.dashboard?.sessions || []).find((session) => session.id === id);
}
function isSessionUnread(id) {
  return typeof state.unreadSessions?.has === "function" && state.unreadSessions.has(id);
}
function persistUnreadSessions() {
  try {
    localStorage.setItem(UNREAD_SESSIONS_STORAGE_KEY, JSON.stringify(Array.from(state.unreadSessions || []).slice(-200)));
  } catch {
    // A storage quota or privacy failure keeps the in-memory mark for this run.
    // 存储配额或隐私模式失败时，只在本次运行内保留未读标记。
  }
}
function setSessionUnread(id, unread, { announceChange = true } = {}) {
  if (!state.unreadSessions || typeof state.unreadSessions.has !== "function") state.unreadSessions = new Set();
  const had = state.unreadSessions.has(id);
  const changed = unread ? !had : had;
  if (unread) state.unreadSessions.add(id);
  else state.unreadSessions.delete(id);
  if (!changed) return false;
  persistUnreadSessions();
  state.signatures.sessions = null;
  if (state.dashboard) renderSessions(state.dashboard.sessions || []);
  if (announceChange) announce(t(unread ? "session-marked-unread" : "session-marked-read"));
  return true;
}
async function loadSessionDetail(id) {
  const current = state.currentSession;
  if (current?.id === id && (Array.isArray(current.turns) || Array.isArray(current.messages))) return current;
  return api(`/api/sessions/${encodeURIComponent(id)}`);
}
function sessionTranscriptMarkdown(session) {
  const title = plainPreview(session?.title) || String(session?.id || "");
  const lines = [`# ${title}`, ""];
  const append = (heading, text) => {
    const value = String(text ?? "").trim();
    if (!value) return;
    lines.push(`## ${heading}`, "", value, "");
  };
  const turns = Array.isArray(session?.turns) ? session.turns : [];
  for (const entry of turns) {
    const parsed = splitTurnAttachments(entry?.input ?? "");
    const request = parsed.text.trim();
    append("用户", request || (parsed.attachments.length ? `（附件：${parsed.attachments.map((item) => item.name).join("、")}）` : ""));
    if (typeof entry?.reply === "string") append("Clone AI", entry.reply);
    else if (entry?.errorSummary || entry?.error) append("错误", entry.errorSummary || entry.error);
  }
  if (turns.length === 0 && Array.isArray(session?.messages)) {
    for (const message of session.messages) {
      append(message?.role === "person" ? "用户" : "Clone AI", message?.text);
    }
  }
  return `${lines.join("\n").replace(/\n{3,}/g, "\n\n").trim()}\n`;
}
function sessionLastReply(session) {
  const turns = Array.isArray(session?.turns) ? session.turns : [];
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const reply = turns[index]?.reply;
    if (typeof reply === "string" && reply.trim()) return reply.trim();
  }
  const messages = Array.isArray(session?.messages) ? session.messages : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role !== "clone") continue;
    const text = messages[index]?.text;
    if (typeof text === "string" && text.trim()) return text.trim();
  }
  return "";
}
async function copySessionMenuValue(id, action) {
  if (action === "copy-id") {
    await copyText(id, t("session-copied-id"));
    return;
  }
  try {
    const session = await loadSessionDetail(id);
    if (action === "copy-markdown") {
      await copyText(sessionTranscriptMarkdown(session), t("session-copied-markdown"));
      return;
    }
    if (action === "copy-last-reply") {
      const reply = sessionLastReply(session);
      if (!reply.trim()) {
        announce(t("session-copy-empty"), true);
        return;
      }
      await copyText(reply, t("session-copied-last-reply"));
    }
  } catch (error) {
    announce(error.message, true);
  }
}
async function forkSessionFromMenu(id, position) {
  try {
    const session = await loadSessionDetail(id);
    const turns = Array.isArray(session?.turns) ? session.turns : [];
    const forkable = turns.filter((entry) => entry?.status === "completed" && typeof entry?.reply === "string" && entry.reply.trim().length > 0);
    const target = position === "first" ? forkable[0] : forkable.at(-1);
    if (target === undefined) {
      announce(t("session-fork-empty"), true);
      return;
    }
    await forkConversationAtTurn(id, target.id);
  } catch (error) {
    announce(error.message, true);
  }
}
async function patchSession(id, patch) {
  const result = await api(`/api/sessions/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  });
  const session = sessionById(id);
  if (session) {
    if (typeof result?.title === "string") session.title = result.title;
    if (typeof result?.pinned === "boolean") session.pinned = result.pinned;
  }
  if (state.currentSession?.id === id) {
    const next = { ...state.currentSession };
    if (typeof result?.title === "string") next.title = result.title;
    if (typeof result?.pinned === "boolean") next.pinned = result.pinned;
    state.currentSession = next;
    if (typeof setTopbar === "function") setTopbar(next);
  }
  state.signatures.sessions = null;
  renderSessions(state.dashboard?.sessions || []);
  return result;
}
async function renameSession(id, rawTitle) {
  const validated = validateSessionTitleInput(rawTitle);
  if (!validated.title) {
    announce(validated.error, true);
    return false;
  }
  try {
    await patchSession(id, { title: validated.title });
    announce(t("session-title-saved"));
    return true;
  } catch (error) {
    announce(error.message, true);
    return false;
  }
}
async function setSessionPinned(id, pinned) {
  try {
    await patchSession(id, { pinned });
    announce(t(pinned ? "session-pinned-notice" : "session-unpinned-notice"));
  } catch (error) {
    announce(error.message, true);
  }
}
function sessionMenuItemMarkup(item) {
  const submenu = Array.isArray(item.submenu) ? item.submenu : [];
  const key = item.key ? `<kbd class="session-context-menu-key">${escape(item.key)}</kbd>` : "";
  const chevron = submenu.length ? `<span class="session-context-menu-chevron" aria-hidden="true">${icon("chevronright")}</span>` : "";
  const button = `<button class="session-context-menu-item${item.danger ? " is-danger" : ""}" type="button" role="menuitem" data-session-menu-action="${escape(item.action)}"${item.key ? ` data-session-menu-key="${escape(item.key)}"` : ""} aria-label="${escape(item.label)}"${item.key ? ` aria-keyshortcuts="${escape(item.key)}"` : ""}${submenu.length ? ' aria-haspopup="menu" aria-expanded="false"' : ""}><span class="session-context-menu-icon" aria-hidden="true">${icon(item.icon)}</span><span class="session-context-menu-label">${escape(item.label)}</span><span class="session-context-menu-meta">${key}${chevron}</span></button>`;
  if (submenu.length === 0) return `<div class="session-context-menu-entry" role="none">${button}</div>`;
  return `<div class="session-context-menu-entry has-submenu" role="none" data-session-menu-entry="${escape(item.action)}">${button}<div class="session-context-submenu" role="menu" aria-label="${escape(item.label)}" hidden>${submenu.map(sessionMenuItemMarkup).join("")}</div></div>`;
}
function sessionMenuMarkup(session) {
  return sessionMenuGroups(session, isSessionUnread(session.id))
    .map((group, index) => `${index > 0 ? '<div class="session-context-menu-divider" role="separator"></div>' : ""}${group.map(sessionMenuItemMarkup).join("")}`)
    .join("");
}
function sessionSubmenuForEntry(entry) {
  return [...entry.children].find((child) => child instanceof HTMLElement && child.classList.contains("session-context-submenu")) ?? null;
}
function sessionTriggerForEntry(entry) {
  return [...entry.children].find((child) => child instanceof HTMLElement && child.classList.contains("session-context-menu-item")) ?? null;
}
function closeSessionSubmenus(menu = $("session-context-menu")) {
  if (!(menu instanceof HTMLElement)) return;
  for (const entry of menu.querySelectorAll(".session-context-menu-entry.has-submenu")) {
    if (!(entry instanceof HTMLElement)) continue;
    entry.classList.remove("is-submenu-open", "is-left");
    const trigger = sessionTriggerForEntry(entry);
    if (trigger instanceof HTMLElement) trigger.setAttribute("aria-expanded", "false");
    const submenu = sessionSubmenuForEntry(entry);
    if (submenu instanceof HTMLElement) {
      submenu.hidden = true;
      submenu.style.top = "0px";
    }
  }
}
function openSessionSubmenu(entry, { focusFirst = false } = {}) {
  const menu = $("session-context-menu");
  if (!(menu instanceof HTMLElement) || !(entry instanceof HTMLElement)) return;
  const submenu = sessionSubmenuForEntry(entry);
  if (!(submenu instanceof HTMLElement)) return;
  if (entry.classList.contains("is-submenu-open") && !submenu.hidden) {
    if (focusFirst) {
      const first = [...submenu.querySelectorAll("[data-session-menu-action]")].find((item) => item instanceof HTMLElement);
      if (first instanceof HTMLElement) first.focus({ preventScroll: true });
    }
    return;
  }
  closeSessionSubmenus(menu);
  entry.classList.add("is-submenu-open");
  const trigger = sessionTriggerForEntry(entry);
  if (trigger instanceof HTMLElement) trigger.setAttribute("aria-expanded", "true");
  submenu.hidden = false;
  const entryRect = entry.getBoundingClientRect();
  const submenuRect = submenu.getBoundingClientRect();
  const margin = 8;
  const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 1024;
  const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 768;
  const openLeft = entryRect.right + 6 + submenuRect.width > viewportWidth - margin
    && entryRect.left - 6 - submenuRect.width >= margin;
  entry.classList.toggle("is-left", openLeft);
  let topOffset = 0;
  if (entryRect.top + submenuRect.height > viewportHeight - margin) {
    topOffset = Math.min(0, viewportHeight - margin - (entryRect.top + submenuRect.height));
  }
  if (entryRect.top + topOffset < margin) topOffset += margin - (entryRect.top + topOffset);
  submenu.style.top = `${topOffset}px`;
  if (focusFirst) {
    const first = [...submenu.querySelectorAll("[data-session-menu-action]")].find((item) => item instanceof HTMLElement);
    if (first instanceof HTMLElement) first.focus({ preventScroll: true });
  }
}
function closeSessionContextMenu({ restoreFocus = false } = {}) {
  const menu = $("session-context-menu");
  if (!(menu instanceof HTMLElement)) return;
  const wasOpen = !menu.hidden;
  closeSessionSubmenus(menu);
  menu.hidden = true;
  menu.innerHTML = "";
  const returnFocus = state.sessionContextMenuReturnFocus;
  state.sessionContextMenuId = null;
  state.sessionContextMenuReturnFocus = null;
  if (restoreFocus && wasOpen && returnFocus instanceof HTMLElement && document.contains(returnFocus)) returnFocus.focus();
}
function openSessionContextMenu(id, { x, y, returnFocus } = {}) {
  const session = sessionById(id);
  const menu = $("session-context-menu");
  if (!session || !(menu instanceof HTMLElement)) return;
  closeSessionContextMenu({ restoreFocus: false });
  state.sessionContextMenuId = id;
  state.sessionContextMenuReturnFocus = returnFocus instanceof HTMLElement
    ? returnFocus
    : (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  menu.setAttribute("aria-label", t("session-menu-label"));
  menu.innerHTML = sessionMenuMarkup(session);
  menu.style.left = "0px";
  menu.style.top = "0px";
  menu.hidden = false;
  const rect = menu.getBoundingClientRect();
  const margin = 8;
  const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 1024;
  const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 768;
  const rawX = Number.isFinite(x) ? x : margin;
  const rawY = Number.isFinite(y) ? y : margin;
  menu.style.left = `${Math.max(margin, Math.min(rawX, viewportWidth - rect.width - margin))}px`;
  menu.style.top = `${Math.max(margin, Math.min(rawY, viewportHeight - rect.height - margin))}px`;
  const first = menu.querySelector('[role="menuitem"]');
  if (first instanceof HTMLElement) first.focus({ preventScroll: true });
}
function startSessionTitleEdit(id, origin = "topbar") {
  const session = sessionById(id) ?? (state.currentSession?.id === id ? state.currentSession : null);
  if (!session || session.kind !== "conversation") return;
  closeSessionContextMenu({ restoreFocus: false });
  if (state.sessionTitleEditor && (state.sessionTitleEditor.id !== id || state.sessionTitleEditor.origin !== origin)) {
    void finishSessionTitleEdit(false);
  }
  state.sessionTitleEditor = { id, origin };
  if (origin === "topbar") {
    const button = $("session-title-button");
    const input = $("session-title-input");
    if (!(button instanceof HTMLElement) || !(input instanceof HTMLInputElement)) return;
    input.value = plainPreview(session.title) || t("new-conversation");
    button.hidden = true;
    input.hidden = false;
    input.focus();
    input.select();
    return;
  }
  state.signatures.sessions = null;
  renderSessions(state.dashboard?.sessions || []);
}
async function finishSessionTitleEdit(save) {
  const editor = state.sessionTitleEditor;
  if (!editor) return false;
  let raw = "";
  if (editor.origin === "topbar") {
    const input = $("session-title-input");
    raw = input instanceof HTMLInputElement ? input.value : "";
  } else {
    const input = [...document.querySelectorAll("[data-session-title-input]")]
      .find((node) => node.dataset.sessionTitleInput === editor.id);
    raw = input instanceof HTMLInputElement ? input.value : "";
  }
  state.sessionTitleEditor = null;
  const topButton = $("session-title-button");
  const topInput = $("session-title-input");
  if (topInput instanceof HTMLElement) topInput.hidden = true;
  if (topButton instanceof HTMLElement) topButton.hidden = false;
  state.signatures.sessions = null;
  renderSessions(state.dashboard?.sessions || []);
  if (!save) {
    if (editor.origin === "topbar" && topButton instanceof HTMLElement && !topButton.disabled) topButton.focus();
    else {
      const row = [...document.querySelectorAll("[data-session-row]")]
        .find((node) => node.getAttribute("data-session-row") === editor.id);
      const target = row?.querySelector(".session");
      if (target instanceof HTMLElement) target.focus();
    }
    return false;
  }
  const validated = validateSessionTitleInput(raw);
  if (!validated.title) {
    announce(validated.error, true);
    return false;
  }
  const current = plainPreview(sessionById(editor.id)?.title ?? state.currentSession?.title) || "";
  if (validated.title === current) return true;
  return renameSession(editor.id, validated.title);
}
async function deleteSession(id) {
  if (state.sessionTitleEditor?.id === id) void finishSessionTitleEdit(false);
  const session = (state.dashboard?.sessions || []).find((item) => item.id === id); const message = session?.kind === "conversation" ? `从列表删除这个对话？它的 ${session?.childCount || 0} 个任务会一起从列表移除。审计记录、记忆和备份会保留，但列表里不再显示。` : session?.parentId ? "从列表删除这条任务？审计记录会保留。" : "从列表删除这条任务？这不会删除本机审计日志、记忆或备份。"; if (!(await confirmDialog(message, "删除"))) return; try { await api(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }); state.scrollPositions.delete(id); state.openDisclosures.delete(id); state.disclosureScrollPositions.delete(id); if (isSessionUnread(id)) { state.unreadSessions.delete(id); persistUnreadSessions(); } if (state.selectedId === id) { state.selectedId = null; localStorage.removeItem("clone-ai:selected-session"); } await refresh({ preserveScroll: false }); announce("会话已从列表删除；审计记录仍然保留。"); } catch (error) { announce(error.message, true); } }
async function forkConversationAtTurn(conversationId, turnId) {
  if (!conversationId || !turnId) return;
  try {
    const result = await api(`/api/conversations/${encodeURIComponent(conversationId)}/fork`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ turnId, newConversationId: mintConversationId() }),
    });
    await refresh({ preserveScroll: false });
    await selectSession(result.conversationId, { scrollToBottom: true });
    announce(`已从该回合分叉出新对话（${result.copiedTurns} 个回合）。`);
  } catch (error) {
    announce(error.message, true);
  }
}
function runSessionMenuAction(id, action) {
  const session = sessionById(id);
  if (action === "rename") startSessionTitleEdit(id, "sidebar");
  else if (action === "pin") void setSessionPinned(id, session?.pinned !== true);
  else if (action === "unread") setSessionUnread(id, !isSessionUnread(id));
  else if (action === "copy-markdown" || action === "copy-last-reply" || action === "copy-id") void copySessionMenuValue(id, action);
  else if (action === "fork-latest") void forkSessionFromMenu(id, "latest");
  else if (action === "fork-first") void forkSessionFromMenu(id, "first");
  else if (action === "delete") void deleteSession(id);
}
$("session-list").addEventListener("click", (event) => { if (event.target instanceof Element && event.target.closest("[data-session-title-input]")) return; closeSessionContextMenu({ restoreFocus: false }); const newSession = event.target.closest("[data-new-session]"); if (newSession) { $("new-session").click(); return; } const remove = event.target.closest("[data-delete-session]"); if (remove) { void deleteSession(remove.dataset.deleteSession); return; } const button = event.target.closest("[data-session]"); if (button) { closeWorkbench(); closeSchedules(); closeSettings(); setSidebarOpen(false); void selectSession(button.dataset.session); } });
$("session-list").addEventListener("contextmenu", (event) => {
  if (event.target instanceof Element && event.target.closest("input, textarea")) return;
  const row = event.target instanceof Element ? event.target.closest("[data-session-row]") : null;
  if (!(row instanceof HTMLElement)) return;
  const id = row.getAttribute("data-session-row");
  if (!id) return;
  event.preventDefault();
  const returnFocus = row.querySelector(".session");
  openSessionContextMenu(id, {
    x: event.clientX,
    y: event.clientY,
    returnFocus: returnFocus instanceof HTMLElement ? returnFocus : document.activeElement,
  });
});
$("session-list").addEventListener("keydown", (event) => {
  const target = event.target;
  if (target instanceof HTMLInputElement && target.matches("[data-session-title-input]")) {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      void finishSessionTitleEdit(true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      void finishSessionTitleEdit(false);
    }
    return;
  }
  if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
  const row = target instanceof Element ? target.closest("[data-session-row]") : null;
  if (!(row instanceof HTMLElement)) return;
  const id = row.getAttribute("data-session-row");
  if (!id) return;
  event.preventDefault();
  const rect = row.getBoundingClientRect();
  openSessionContextMenu(id, { x: rect.left + 16, y: rect.bottom - 4, returnFocus: target instanceof HTMLElement ? target : row });
});
$("session-list").addEventListener("focusout", (event) => {
  if (event.target instanceof HTMLElement && event.target.matches("[data-session-title-input]")) void finishSessionTitleEdit(true);
});
$("session-title-button").addEventListener("click", () => {
  if (state.selectedId) startSessionTitleEdit(state.selectedId, "topbar");
});
$("session-title-input").addEventListener("keydown", (event) => {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === "Enter") {
    event.preventDefault();
    void finishSessionTitleEdit(true);
  } else if (event.key === "Escape") {
    event.preventDefault();
    void finishSessionTitleEdit(false);
  }
});
$("session-title-input").addEventListener("blur", () => {
  if (state.sessionTitleEditor?.origin === "topbar") void finishSessionTitleEdit(true);
});
$("session-context-menu").addEventListener("click", (event) => {
  const item = event.target instanceof Element ? event.target.closest("[data-session-menu-action]") : null;
  if (!(item instanceof HTMLElement)) return;
  const entry = item.closest(".session-context-menu-entry.has-submenu");
  if (item.hasAttribute("aria-haspopup") && entry instanceof HTMLElement) {
    openSessionSubmenu(entry, { focusFirst: true });
    return;
  }
  const id = state.sessionContextMenuId;
  if (!id) return;
  const action = item.dataset.sessionMenuAction;
  closeSessionContextMenu({ restoreFocus: false });
  runSessionMenuAction(id, action);
});
$("session-context-menu").addEventListener("mouseover", (event) => {
  const menu = $("session-context-menu");
  if (!(menu instanceof HTMLElement) || menu.hidden || !(event.target instanceof Element)) return;
  const submenuEntry = event.target.closest(".session-context-menu-entry.has-submenu");
  if (submenuEntry instanceof HTMLElement) openSessionSubmenu(submenuEntry);
  else if (event.target.closest(".session-context-menu-item")) closeSessionSubmenus(menu);
});
document.addEventListener("pointerdown", (event) => {
  if (!state.sessionContextMenuId) return;
  const menu = $("session-context-menu");
  if (menu instanceof HTMLElement && event.target instanceof Node && menu.contains(event.target)) return;
  closeSessionContextMenu({ restoreFocus: false });
}, true);
document.addEventListener("keydown", (event) => {
  if (!state.sessionContextMenuId) return;
  const menu = $("session-context-menu");
  if (!(menu instanceof HTMLElement)) return;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    const openEntry = menu.querySelector(".session-context-menu-entry.is-submenu-open");
    if (openEntry instanceof HTMLElement) {
      closeSessionSubmenus(menu);
      const trigger = sessionTriggerForEntry(openEntry);
      if (trigger instanceof HTMLElement) trigger.focus({ preventScroll: true });
      return;
    }
    closeSessionContextMenu({ restoreFocus: true });
    return;
  }
  if (event.key === "Tab") {
    closeSessionContextMenu({ restoreFocus: false });
    return;
  }
  const active = document.activeElement;
  const activeSubmenu = active instanceof Element ? active.closest(".session-context-submenu") : null;
  const scope = activeSubmenu instanceof HTMLElement ? activeSubmenu : menu;
  const items = [...scope.querySelectorAll(":scope > .session-context-menu-entry > .session-context-menu-item")]
    .filter((item) => item instanceof HTMLElement);
  if (!items.length) return;
  if (event.key === "ArrowRight") {
    const trigger = active instanceof HTMLElement && active.hasAttribute("aria-haspopup")
      ? active.closest(".session-context-menu-entry.has-submenu")
      : null;
    if (trigger instanceof HTMLElement) {
      event.preventDefault();
      openSessionSubmenu(trigger, { focusFirst: true });
      return;
    }
  }
  if (event.key === "ArrowLeft" && activeSubmenu instanceof HTMLElement) {
    const entry = activeSubmenu.closest(".session-context-menu-entry.has-submenu");
    event.preventDefault();
    closeSessionSubmenus(menu);
    if (entry instanceof HTMLElement) {
      const trigger = sessionTriggerForEntry(entry);
      if (trigger instanceof HTMLElement) trigger.focus({ preventScroll: true });
    }
    return;
  }
  if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
    const shortcut = items.find((item) => item.dataset.sessionMenuKey === event.key.toUpperCase());
    if (shortcut instanceof HTMLElement) {
      event.preventDefault();
      shortcut.click();
    }
    return;
  }
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;
  event.preventDefault();
  const current = items.indexOf(document.activeElement);
  let next = 0;
  if (event.key === "ArrowDown") next = (current + 1 + items.length) % items.length;
  else if (event.key === "ArrowUp") next = (current - 1 + items.length) % items.length;
  else if (event.key === "End") next = items.length - 1;
  items[next].focus({ preventScroll: true });
}, true);
window.addEventListener("resize", () => {
  if (state.sessionContextMenuId) closeSessionContextMenu({ restoreFocus: false });
});
document.addEventListener("scroll", (event) => {
  if (!state.sessionContextMenuId) return;
  const menu = $("session-context-menu");
  if (menu instanceof HTMLElement && event.target instanceof Node && menu.contains(event.target)) return;
  closeSessionContextMenu({ restoreFocus: false });
}, true);
$("conversation-inner").addEventListener("click", (event) => { const outcomeLoad = event.target.closest("[data-outcome-load]"); if (outcomeLoad) { const id = outcomeLoad.dataset.outcomeLoad || ""; const item = visibleOutcomes(state.currentSession).map((entry) => entry.item).find((candidate) => candidate.id === id) ?? knownDeliverable(id); if (item !== undefined) { outcomeLoad.disabled = true; void loadOutcomePreview(item); } return; } const outcomeReveal = event.target.closest("[data-outcome-reveal]"); if (outcomeReveal) { void revealDeliverable(outcomeReveal.dataset.outcomeReveal || ""); return; } const suggestion = event.target.closest("[data-suggestion]"); if (suggestion) { $("query").value = suggestion.dataset.suggestion; resizeComposer(); $("query").focus(); } const agentSettings = event.target.closest("[data-open-agent-settings]"); if (agentSettings) { notifyDesktopNavigation("agents"); openSettings(); selectSettingsSection("agents"); return; } const fork = event.target.closest("[data-fork-turn]"); if (fork) { void forkConversationAtTurn(fork.dataset.forkConversation || "", fork.dataset.forkTurn || ""); return; } const turnAudit = event.target.closest("[data-open-turn-audit]"); if (turnAudit) { openSettings(); selectSettingsSection("audit"); window.CloneAudit?.showTurns?.(turnAudit.dataset.openTurnAudit || "", turnAudit.dataset.openTurnConversation || ""); return; } const agentRun = event.target.closest("[data-open-agent-run]"); if (agentRun) { state.agentFocus = { runId: agentRun.dataset.openAgentRun, agentId: agentRun.dataset.agentId }; void selectSession(agentRun.dataset.openAgentRun); return; } const openConversation = event.target.closest("[data-open-conversation]"); if (openConversation) { void selectSession(openConversation.dataset.openConversation, { scrollToBottom: true }); return; } const answerQuestion = event.target.closest("[data-answer-question]"); if (answerQuestion) { void answerOwnerQuestion(answerQuestion.dataset.answerQuestion, { choiceId: answerQuestion.dataset.questionChoice }); return; } const questionOther = event.target.closest("[data-question-other]"); if (questionOther) { const box = document.querySelector(`[data-question-other-box="${CSS.escape(questionOther.dataset.questionOther)}"]`); if (box) { box.hidden = !box.hidden; if (!box.hidden) box.querySelector("input")?.focus(); } return; } const questionOtherSubmit = event.target.closest("[data-question-other-submit]"); if (questionOtherSubmit) { const input = document.querySelector(`[data-question-other-input="${CSS.escape(questionOtherSubmit.dataset.questionOtherSubmit)}"]`); void answerOwnerQuestion(questionOtherSubmit.dataset.questionOtherSubmit, { text: input?.value ?? "" }); return; } const approval = event.target.closest("[data-approve]"); if (approval) void approve(approval.dataset.approve); const rejection = event.target.closest("[data-reject]"); if (rejection) void reject(rejection.dataset.reject); const review = event.target.closest("[data-review]"); if (review) void reviewResult(review.dataset.review, review.dataset.reviewDecision); const tableExport = event.target.closest("[data-export-table]"); if (tableExport) { exportMarkdownTable(tableExport.dataset.exportCsv || ""); return; } const copyButton = event.target.closest("[data-copy-code]"); if (copyButton) { void copyMarkdownCode(copyButton); return; } const expand = event.target.closest("[data-expand]"); if (expand) { const text = expand.parentElement?.querySelector(".clone-text"); if (text) { const collapsed = text.classList.toggle("collapsed"); expand.textContent = collapsed ? "展开全部" : "收起"; } } });
$("conversation-inner").addEventListener("click", (event) => {
  const button = event.target instanceof Element
    ? event.target.closest("[data-copy-turn], [data-copy-message], [data-copy-live-query], [data-copy-live-reply]")
    : null;
  if (!(button instanceof HTMLElement)) return;
  if (button.dataset.copying === "true") return;
  let value = "";
  if (button.hasAttribute("data-copy-live-query") || button.hasAttribute("data-copy-live-reply")) {
    const resolver = liveCopySources.get(button);
    value = typeof resolver === "function" ? String(resolver() ?? "") : "";
  } else if (button.dataset.copyTurn !== undefined) {
    const entry = (state.currentSession?.turns || []).find((candidate) => String(candidate?.id ?? "") === String(button.dataset.copyTurn || ""));
    if (entry !== undefined) {
      const role = button.dataset.copyRole || "reply";
      value = role === "query"
        ? splitTurnAttachments(entry.input || "").text.trim()
        : role === "error"
          ? String(entry.errorSummary || entry.error || "")
          : String(entry.reply || "");
    }
  } else if (button.dataset.copyMessage !== undefined) {
    const message = (state.currentSession?.messages || []).find((candidate) => String(candidate?.id ?? "") === String(button.dataset.copyMessage || ""));
    value = String(message?.text || "");
  }
  if (!value.trim()) {
    const host = button.closest(".turn-query, .log-entry, .message");
    const body = button.hasAttribute("data-copy-live-query") || button.dataset.copyRole === "query"
      ? host?.querySelector(".turn-query-text")
      : host?.querySelector(".log-reply, .clone-text, .message-copy, .log-error p");
    value = body?.textContent || "";
  }
  void copyMessageText(value, button);
});
$("conversation-inner").addEventListener("toggle", rememberDisclosure, true);
$("conversation-inner").addEventListener("scroll", rememberDisclosureScroll, true);
document.querySelector(".settings-nav")?.addEventListener("keydown", (event) => {
  const key = event.key;
  const moves = { ArrowDown: "next", ArrowRight: "next", ArrowUp: "previous", ArrowLeft: "previous", Home: "home", End: "end" };
  const direction = moves[key];
  if (direction === undefined) return;
  event.preventDefault();
  moveSettingsFocus(direction);
});
document.querySelector(".settings-nav")?.addEventListener("click", (event) => {
  const tab = event.target.closest("[data-settings-section]");
  if (tab) tab.focus();
});
$("settings-panel-tools")?.addEventListener("click", (event) => {
  const emailProvider = event.target.closest("[data-email-provider]");
  if (emailProvider) {
    state.emailConnectorProvider = emailProvider.dataset.emailProvider || "gmail";
    renderEmailConnector();
    return;
  }
  const emailOpen = event.target.closest("[data-email-open-url]");
  if (emailOpen) {
    openExternalUrl(emailOpen.dataset.emailOpenUrl || "");
    return;
  }
  const toggle = event.target.closest("[data-tool-toggle]");
  if (toggle) {
    void toggleMcpServer(toggle.dataset.toolToggle, toggle.dataset.toolEnabled === "true");
    return;
  }
  const remove = event.target.closest("[data-tool-remove]");
  if (remove) {
    void removeMcpServerFromUi(remove.dataset.toolRemove);
    return;
  }
  if (event.target.closest("#tool-install-probe")) {
    void probeInstall();
    return;
  }
  if (event.target.closest("#tool-install-confirm")) {
    void installMcpServerFromUi();
    return;
  }
  if (event.target.closest("#tool-market-probe")) {
    void probeMarketEntry();
    return;
  }
  if (event.target.closest("#tool-market-install")) {
    void installFromMarket();
    return;
  }
  const skillInstall = event.target.closest("#skill-market-install");
  if (skillInstall) {
    void installSkillFromUi(skillInstall.dataset.skillInstall);
    return;
  }
  const preset = event.target.closest("[data-install-preset]");
  if (preset) {
    // A preset assigns one risk to every probed tool in this form; the owner
    // can still change a single row afterwards.
    // 预设把同一个风险赋给本例中每个探测到的工具；所有者之后仍可单独修改某一行。
    const host = preset.closest(".tool-install-tools");
    for (const select of host?.querySelectorAll("[data-install-risk]") ?? []) select.value = preset.dataset.installPreset;
    return;
  }
  const serverDetail = event.target.closest("[data-tool-detail]");
  if (serverDetail) {
    openToolsView({ kind: "server", id: serverDetail.dataset.toolDetail });
    return;
  }
  const marketButton = event.target.closest("[data-tools-market]");
  if (marketButton) {
    openToolsMarket(marketButton.dataset.toolsMarket);
    return;
  }
  const installCard = event.target.closest("[data-market-install-card]");
  if (installCard) {
    void installMarketCard(installCard);
    return;
  }
  const manageCard = event.target.closest("[data-market-manage]");
  if (manageCard) {
    openMarketManagement(manageCard.dataset.marketManage);
    return;
  }
  const skillEntry = event.target.closest("[data-skill-entry]");
  if (skillEntry) {
    openToolsView({ kind: "skill-entry", name: skillEntry.dataset.skillEntry });
    return;
  }
  const skillDetail = event.target.closest("[data-skill-detail]");
  if (skillDetail) {
    openToolsView({ kind: "skill", name: skillDetail.dataset.skillDetail });
    return;
  }
  const skillRemove = event.target.closest("[data-skill-remove]");
  if (skillRemove) {
    void removeSkillFromUi(skillRemove.dataset.skillRemove);
    return;
  }
  if (event.target.closest("[data-tools-back]")) {
    backToolsView();
    return;
  }
  if (event.target.closest("[data-tools-refresh]")) {
    void refreshToolsCatalog();
    void loadEmailConnector({ force: true });
    if (state.toolsMarketLoaded) void refreshToolsMarket();
    if (state.skillsMarketLoaded) void refreshSkillMarket();
  }
});
$("settings-panel-tools")?.addEventListener("submit", (event) => {
  if (event.target instanceof HTMLFormElement && event.target.id === "email-connector-form") {
    event.preventDefault();
    void saveEmailConnector();
  }
});
let toolsMarketSearchTimer;
let skillsMarketSearchTimer;
$("settings-panel-tools")?.addEventListener("input", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement)) return;
  if (target.id === "tools-market-search") {
    clearTimeout(toolsMarketSearchTimer);
    const value = target.value;
    toolsMarketSearchTimer = setTimeout(() => { void refreshToolsMarket(value); }, 160);
  } else if (target.id === "skills-market-search") {
    clearTimeout(skillsMarketSearchTimer);
    const value = target.value;
    skillsMarketSearchTimer = setTimeout(() => { void refreshSkillMarket(value); }, 160);
  }
});
document.querySelector(".settings-content")?.addEventListener("scroll", (event) => {
  const content = event.currentTarget;
  if (!(content instanceof HTMLElement) || state.settingsSection === undefined) return;
  state.settingsScroll = state.settingsScroll || new Map();
  state.settingsScroll.set(state.settingsSection, content.scrollTop);
}, { passive: true });
$("authority-root").addEventListener("change", (event) => {
  const select = event.target.closest("[data-authority-domain]");
  if (select) void setAuthorityDomain(select.dataset.authorityDomain, select.value);
});
$("authority-root").addEventListener("click", (event) => {
  const button = event.target.closest("[data-authority-revoke]");
  if (button) void revokeAuthorityPolicy(button.dataset.authorityRevoke);
});
$("authority-root").addEventListener("submit", (event) => {
  if (event.target.id !== "authority-policy-form") return;
  event.preventDefault();
  void addAuthorityPolicy(event.target);
});
$("data-export-choose").addEventListener("click", () => void exportOwnerDataFromDesktop());
$("data-export-reveal").addEventListener("click", revealExport);
$("config-locale")?.addEventListener("change", () => void saveLocale());
$("schedule-open").addEventListener("click", openSchedules);
$("nav-agent")?.addEventListener("click", () => { closeWorkbench(); closeSchedules(); openSettings(); selectSettingsSection("agents"); });
$("nav-memory")?.addEventListener("click", () => { closeWorkbench(); closeSchedules(); openSettings(); selectSettingsSection("memory"); });
$("nav-settings")?.addEventListener("click", () => { closeWorkbench(); closeSchedules(); openSettings(); selectSettingsSection("situation"); });
$("mobile-open")?.addEventListener("click", openMobileBinding);
$("schedule-close").addEventListener("click", closeSchedules);
function setSidebarOpen(open) {
  const wasOpen = document.body.classList.contains("sidebar-open");
  if (open && voiceInput.state !== "idle") cancelVoiceInput({ restore: true });
  document.body.classList.toggle("sidebar-open", open);
  const menu = $("menu-open");
  menu?.setAttribute("aria-expanded", String(open));
  const sidebar = document.querySelector(".sidebar");
  if (open) {
    const target = sidebar?.querySelector('.session[aria-current="true"], #new-session');
    if (target instanceof HTMLElement) target.focus();
  } else if (wasOpen && document.activeElement instanceof HTMLElement && sidebar?.contains(document.activeElement)) {
    menu?.focus();
  }
}
$("menu-open").addEventListener("click", () => setSidebarOpen(true));
$("sidebar-backdrop").addEventListener("click", () => setSidebarOpen(false));
$("settings-close").addEventListener("click", closeSettings);
$("workbench-dev-toggle")?.addEventListener("click", () => setWorkbenchOpen(!state.workbenchOpen));
$("workbench-dev-close")?.addEventListener("click", () => setWorkbenchOpen(false));
$("workbench-dev-backdrop")?.addEventListener("click", () => setWorkbenchOpen(false));
$("workbench-dev")?.querySelector(".workbench-dev-tabs")?.addEventListener("click", (event) => {
  const target = event.target instanceof Element ? event.target.closest("[data-workbench-dev-tab]") : null;
  if (target instanceof HTMLElement && target.dataset.workbenchDevTab !== undefined) selectWorkbenchTab(target.dataset.workbenchDevTab);
});
$("workbench-dev")?.querySelector(".workbench-dev-tabs")?.addEventListener("keydown", (event) => {
  if (!(event.target instanceof HTMLElement) || event.target.getAttribute("role") !== "tab") return;
  const tabs = [...$("workbench-dev").querySelectorAll("[data-workbench-dev-tab]")];
  const index = tabs.indexOf(event.target);
  if (index < 0) return;
  let next = index;
  if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
  else if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
  else if (event.key === "Home") next = 0;
  else if (event.key === "End") next = tabs.length - 1;
  else return;
  event.preventDefault();
  const tab = tabs[next]?.dataset.workbenchDevTab;
  if (tab !== undefined) {
    selectWorkbenchTab(tab);
    const button = workbenchTabButton(tab);
    if (button instanceof HTMLElement) button.focus();
  }
});
$("workbench-file-query")?.addEventListener("input", (event) => {
  state.workbenchFileQuery = event.target instanceof HTMLInputElement ? event.target.value : "";
  state.workbenchFilesLoaded = false;
  if (workbenchFileTimer !== null) clearTimeout(workbenchFileTimer);
  workbenchFileTimer = window.setTimeout(() => {
    workbenchFileTimer = null;
    void loadWorkbenchFiles(state.workbenchFileQuery);
  }, 160);
});
$("workbench-files-refresh")?.addEventListener("click", () => { state.workbenchFilesLoaded = false; void loadWorkbenchFiles(); });
$("workbench-trace-refresh")?.addEventListener("click", () => {
  if (activeWorkbenchTrace) void openWorkbenchTrace(activeWorkbenchTrace);
  else void loadWorkbenchTrace();
});
$("workbench-trace-outcome")?.addEventListener("click", (event) => {
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;
  const open = target.closest("[data-outcome-open]");
  if (open instanceof HTMLElement) { setWorkbenchOpen(false); void openOutcome(open.dataset.outcomeOpen || ""); return; }
  const reveal = target.closest("[data-outcome-reveal]");
  if (reveal instanceof HTMLElement) { void revealDeliverable(reveal.dataset.outcomeReveal || ""); return; }
  const copy = target.closest("[data-outcome-copy]");
  if (copy instanceof HTMLElement) { void copyDeliverablePath(copy.dataset.outcomeCopy || ""); return; }
  if (target.closest("[data-open-local-workspace]")) void openLocalWorkspace();
});
$("workbench-commands-refresh")?.addEventListener("click", () => { void loadWorkbenchCommands(); });
$("workbench-commands")?.addEventListener("click", (event) => {
  const button = event.target instanceof Element ? event.target.closest("[data-copy-command]") : null;
  if (!(button instanceof HTMLElement)) return;
  const entry = state.workbenchCommands[Number(button.dataset.copyCommand)];
  if (entry !== undefined) void copyText(String(entry.command ?? ""), "命令已复制。");
});
$("workbench-file-list")?.addEventListener("click", (event) => {
  const button = event.target instanceof Element ? event.target.closest("[data-workbench-file]") : null;
  if (button instanceof HTMLElement) void openWorkbenchFile(Number(button.dataset.workbenchFile));
});
$("workbench-file-back")?.addEventListener("click", closeWorkbenchFile);
$("workbench-file-copy")?.addEventListener("click", () => {
  if (activeWorkbenchFile === undefined) return;
  void copyText(String(activeWorkbenchFile.value ?? activeWorkbenchFile.path ?? ""), t("workbench-file-copied"));
});
$("workbench-trace-list")?.addEventListener("click", (event) => {
  const button = event.target instanceof Element ? event.target.closest("[data-workbench-trace]") : null;
  if (button instanceof HTMLElement) void openWorkbenchTrace(Number(button.dataset.workbenchTrace));
});
$("workbench-trace-back")?.addEventListener("click", closeWorkbenchTrace);
$("settings-modal").addEventListener("click", (event) => { const button = event.target.closest("[data-settings-section]"); if (button) selectSettingsSection(button.dataset.settingsSection); });
$("whatsapp-binding-form")?.addEventListener("submit", (event) => { event.preventDefault(); void saveWhatsAppBinding(); });
$("whatsapp-binding-form")?.addEventListener("input", () => { state.whatsappDirty = true; syncWhatsAppSaveState(); });
$("whatsapp-verify")?.addEventListener("click", () => void verifyWhatsAppBinding());
$("whatsapp-stop-bridge")?.addEventListener("click", () => void stopWhatsAppBridge());
$("whatsapp-generate-token")?.addEventListener("click", generateWhatsAppVerifyToken);
$("whatsapp-copy-token")?.addEventListener("click", () => void copyText($("whatsapp-verify-token")?.value ?? "", "Verify Token 已复制。"));
$("whatsapp-start-tunnel")?.addEventListener("click", () => void startWhatsAppTunnel());
$("whatsapp-stop-tunnel")?.addEventListener("click", () => void stopWhatsAppTunnel());
$("whatsapp-install-cloudflared")?.addEventListener("click", () => void installCloudflared());
$("whatsapp-copy-webhook")?.addEventListener("click", () => void copyText(state.whatsapp?.tunnel?.webhookUrl || "", "Webhook 地址已复制。"));
$("whatsapp-open-meta")?.addEventListener("click", openMetaDeveloperConsole);
$("schedule-form").addEventListener("submit", (event) => { event.preventDefault(); void createSchedule($("schedule-query").value.trim()); });
$("schedule-kind").addEventListener("change", renderScheduleOptions);
$("schedule-list").addEventListener("click", (event) => { const report = event.target.closest("[data-report-day]"); if (report) { void resolveReportDelivery(report.dataset.reportDay, report.dataset.resolution); return; } const occurrence = event.target.closest("[data-schedule-occurrence]"); if (occurrence) { void resolveScheduleOccurrence(occurrence.dataset.scheduleOccurrence, occurrence.dataset.resolution); return; } const button = event.target.closest("[data-schedule-toggle]"); if (button) void setScheduleEnabled(button.dataset.scheduleToggle, button.dataset.scheduleEnabled === "true"); });
$("agent-page").addEventListener("click", (event) => {
  const refresh = event.target.closest("[data-settings-refresh], [data-gateway-refresh]");
  if (refresh) { void refreshGateways({ announceFailure: true }); return; }
  const applyGateway = event.target.closest("[data-gateway-apply]");
  if (applyGateway) { void useGatewayModel(); return; }
  const clearGateway = event.target.closest("[data-gateway-clear]");
  if (clearGateway) { void clearGatewayModel(); return; }
});
$("agent-page").addEventListener("focusin", (event) => {
  if (!(event.target instanceof HTMLElement)) return;
  if (event.target.id.length > 0) agentPageFocusId = event.target.id;
  agentPageFocusSelector = agentFocusSelectorOf(event.target);
});
$("agent-page").addEventListener("submit", (event) => {
  if (event.target instanceof HTMLFormElement && event.target.id === "provider-connect-form") {
    event.preventDefault();
    void connectProviderFromForm();
  }
});
$("models-page")?.addEventListener("click", (event) => {
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;
  const officialLogin = target.closest("[data-official-login]");
  if (officialLogin) { openExternalUrl(officialLogin.dataset.loginUrl || ""); return; }
  const subscriptionImport = target.closest("[data-subscription-import]");
  if (subscriptionImport) { void importModelAccountFromUi(subscriptionImport.dataset.subscriptionImport || "", "subscription"); return; }
  const accountImport = target.closest("[data-account-import]");
  if (accountImport) { void importModelAccountFromUi(accountImport.dataset.accountImport || ""); return; }
  const apiPlatform = target.closest("[data-api-platform]");
  if (apiPlatform) {
    const platformId = apiPlatform.dataset.apiPlatform || "";
    const platform = state.modelAccounts.find((entry) => entry.id === platformId);
    if (!platform) return;
    if (state.providerForm.platform === platformId) {
      state.providerForm = { platform: "", providerId: "", baseUrl: "", apiKey: "", model: "", models: [], busy: false, error: "", success: "" };
    } else {
      state.providerForm = { platform: platformId, providerId: platform.api?.providerId || "", baseUrl: platform.api?.baseUrl || "", apiKey: "", model: "", models: [], busy: false, error: "", success: "" };
    }
    state.signatures.modelsPage = "";
    renderModelsPage();
    return;
  }
  const apiClose = target.closest("[data-api-close]");
  if (apiClose) {
    state.providerForm = { platform: "", providerId: "", baseUrl: "", apiKey: "", model: "", models: [], busy: false, error: "", success: "" };
    state.signatures.modelsPage = "";
    renderModelsPage();
    return;
  }
  const discoverModels = target.closest("[data-provider-discover]");
  if (discoverModels) { void discoverProviderModels(); return; }
  const switchModelButton = target.closest("[data-switch-model]");
  if (switchModelButton) { void switchToModel(switchModelButton.dataset.switchModel || ""); return; }
  const magpieToggle = target.closest("[data-magpie-toggle]");
  if (magpieToggle) {
    state.modelMagpieOpen = !state.modelMagpieOpen;
    state.signatures.modelsPage = "";
    renderModelsPage();
    return;
  }
  const magpieImport = target.closest("[data-magpie-import]");
  if (magpieImport) { void importMagpieModels(); return; }
  const magpieApply = target.closest("[data-magpie-select-apply]");
  if (magpieApply) { void switchToModel($("models-magpie-select")?.value || ""); return; }
  const copyButton = target.closest("[data-copy-text]");
  if (copyButton) { void copyText(copyButton.dataset.copyText || "", "已复制。"); return; }
  const tutorial = target.closest("[data-api-tutorial]");
  if (tutorial) {
    event.preventDefault();
    const guide = $(`models-guide-${tutorial.dataset.apiTutorial || ""}`);
    if (guide instanceof HTMLElement) {
      guide.scrollIntoView({ behavior: "smooth", block: "start" });
      guide.classList.add("is-highlight");
      setTimeout(() => guide.classList.remove("is-highlight"), 1400);
    }
  }
});
$("models-page")?.addEventListener("submit", (event) => {
  if (event.target instanceof HTMLFormElement && event.target.id === "provider-connect-form") {
    event.preventDefault();
    void connectProviderFromForm();
  }
});
$("models-page")?.addEventListener("input", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement)) return;
  if (target.id === "magpie-api-url") state.modelMagpieEndpoint = target.value;
  if (target.id === "magpie-api-key") state.modelMagpieKey = target.value;
});
$("models-page")?.addEventListener("change", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLSelectElement) || target.id !== "models-magpie-select") return;
  state.modelMagpiePick = target.value;
  state.signatures.modelsPage = "";
  renderModelsPage();
});
$("audit-session-list").addEventListener("click", (event) => { const button = event.target.closest("[data-open-audit-run]"); if (button) { closeSettings(); void selectSession(button.dataset.openAuditRun); } });
$("memory-candidates").addEventListener("click", (event) => { const promote = event.target.closest("[data-promote-candidate]"); if (promote) { void decideCandidate(promote.dataset.promoteCandidate, "promote"); return; } const reject = event.target.closest("[data-reject-candidate]"); if (reject) void decideCandidate(reject.dataset.rejectCandidate, "reject"); });
$("library-list").addEventListener("click", (event) => { const conflict = event.target.closest("[data-memory-conflict]"); if (conflict) { void keepMemoryFile(conflict.dataset.memoryConflict); return; } const save = event.target.closest("[data-save-library]"); if (save) { void saveLibraryMemory(save.dataset.saveLibrary); return; } const source = event.target.closest("[data-open-memory-source]"); if (source) { closeSettings(); void selectSession(source.dataset.openMemorySource); } });
$("library-create").addEventListener("click", () => void createLibraryMemory());
$("opportunity-strip").addEventListener("click", (event) => { const toggle = event.target.closest("[data-toggle-opportunities]"); if (toggle) { toggleOpportunities(); return; } const settings = event.target.closest("[data-open-failure-settings]"); if (settings) { notifyDesktopNavigation("agents"); openSettings(); selectSettingsSection("agents"); return; } const accept = event.target.closest("[data-accept-opportunity]"); if (accept) { void decideOpportunity(accept.dataset.acceptOpportunity, "accept"); return; } const dismiss = event.target.closest("[data-dismiss-opportunity]"); if (dismiss) void decideOpportunity(dismiss.dataset.dismissOpportunity, "dismiss"); });
$("context-search-form").addEventListener("submit", (event) => { event.preventDefault(); const query = $("context-search-query").value.trim(); if (query.length === 0) { announce("请输入内容来搜索历史。", true); return; } void searchContextHistory(query); });
$("context-window-form")?.addEventListener("submit", (event) => { void saveContextWindowForm(event); });
$("context-window-reset-all")?.addEventListener("click", () => { void resetAllContextWindows(); });
$("context-window-refresh-models")?.addEventListener("click", () => {
  void loadModelOptions({ force: true }).then(() => renderContextWindowSettings());
  void refreshGateways();
});
$("context-window-global")?.addEventListener("input", updateContextWindowPreviewCells);
$("context-window-models")?.addEventListener("input", (event) => {
  if (event.target instanceof HTMLInputElement && event.target.hasAttribute("data-context-window-model")) updateContextWindowPreviewCells();
});
document.addEventListener("click", (event) => {
  const target = event.target instanceof Element ? event.target.closest("[data-open-context-window-settings]") : null;
  if (!target) return;
  openSettings();
  selectSettingsSection("context");
});
$("memory-search-form").addEventListener("submit", (event) => { event.preventDefault(); const query = $("memory-search-query").value.trim(); if (query.length === 0) { announce("请输入内容来测试检索。", true); return; } void searchMemories(query); });
$("new-session").addEventListener("click", () => { if (state.sessionTitleEditor) void finishSessionTitleEdit(false); if (voiceInput.state !== "idle") cancelVoiceInput({ restore: false }); closeSlashMenu(); closeComposerChoice({ focus: false }); closeContextPopover({ focus: false }); state.sessionEpoch += 1; notifyDesktopNavigation("conversation"); closeWorkbench(); closeSchedules(); closeSettings(); setSidebarOpen(false); rememberCurrentScroll(); const selected = (state.dashboard?.sessions || []).find((session) => session.id === state.selectedId); const selectedConversation = state.selectedId === MAIN_CONVERSATION_ID || (state.selectedId?.startsWith("conversation-") ?? false) || (state.selectedId?.startsWith("whatsapp:") ?? false) ? state.selectedId : selected?.conversationId ?? selected?.parentId; state.routeContext = selectedConversation ? { kind: "conversation", id: selectedConversation } : null; state.routing = false; if (state.selectedId) state.drafts.set(state.selectedId, $("query").value); else state.drafts.set("__new-request__", $("query").value); state.composingNew = true; state.newConversationId = null; $("query").value = state.drafts.get("__new-request__") || ""; resizeComposer(); state.selectedId = null; state.contextLedger = null; state.contextLedgerConversation = ""; renderContextTrigger(); localStorage.removeItem("clone-ai:selected-session"); syncComposer(); renderSessions(state.dashboard?.sessions || []); renderSession(null); $("query").focus(); });
$("submit").addEventListener("click", handleComposerActionClick);
startComputerUseHudPolling();
document.addEventListener("click", async (event) => {
  const button = event.target instanceof Element ? event.target.closest("[data-cancel-run]") : null;
  if (!button) return;
  const runId = button.getAttribute("data-cancel-run");
  const item = state.hudActiveItem || {};
  if (!runId && !item.conversationId) return;
  button.disabled = true;
  try {
    await stopComputerUseItem({ ...item, ...(runId ? { runId } : {}) });
    announce(t("skydive-stopped"));
    await refresh({ preserveScroll: true });
  } catch (error) {
    button.disabled = false;
    announce(error.message, true);
  }
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && state.composerChoiceOpen) {
    event.preventDefault();
    setComposerChoiceOpen(false);
    return;
  }
  if (event.key === "Escape" && voiceInput.state !== "idle") {
    event.preventDefault();
    cancelVoiceInput({ restore: true, announceMessage: true });
    return;
  }
  if (event.key === "Escape" && !state.commandPaletteOpen && currentStream() !== undefined) { event.preventDefault(); stopActiveTurn(); }
});
$("request-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (voiceInput.state !== "idle") {
    if (voiceInput.state === "processing") {
      voiceInput.autoSend = voiceInput.emptyDraft && state.simpleExperience?.voiceAutoSend !== false;
      announce(t("voice-processing"));
      return;
    }
    if (voiceInput.state === "starting") {
      cancelVoiceInput({ restore: true });
      return;
    }
    voiceInput.autoSend = voiceInput.emptyDraft && state.simpleExperience?.voiceAutoSend !== false;
    stopVoiceInput();
    announce(t("voice-processing"));
    return;
  }
  const query = $("query").value.trim();
  if (query.length === 0 && state.attachments.length === 0 && state.attachmentsPending.length === 0) { announce("请输入你想推进的事情，或添加图片/视频/文档。", true); return; }
  void createSession(query);
});
$("composer-choice-trigger")?.addEventListener("click", () => setComposerChoiceOpen(!state.composerChoiceOpen));
$("composer-choice-trigger")?.addEventListener("keydown", (event) => {
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    setComposerChoiceOpen(true);
  }
});
$("composer-choice-menu")?.addEventListener("click", (event) => {
  const target = event.target instanceof Element
    ? event.target.closest("[data-composer-choice-model], [data-composer-choice-effort]")
    : null;
  if (!target) return;
  if (target.hasAttribute("data-composer-choice-model")) {
    applyComposerChoice({ model: target.getAttribute("data-composer-choice-model") || "" });
  } else {
    applyComposerChoice({ effort: target.getAttribute("data-composer-choice-effort") || "" });
  }
  setComposerChoiceOpen(false);
});
$("composer-choice-menu")?.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    setComposerChoiceOpen(false);
    return;
  }
  const items = [...$("composer-choice-menu").querySelectorAll(".composer-choice-item")];
  const index = items.indexOf(document.activeElement);
  let next = -1;
  if (event.key === "ArrowDown") next = Math.min(items.length - 1, index + 1);
  else if (event.key === "ArrowUp") next = Math.max(0, index - 1);
  else if (event.key === "Home") next = 0;
  else if (event.key === "End") next = items.length - 1;
  else return;
  event.preventDefault();
  if (next >= 0) items[next]?.focus();
});
document.addEventListener("click", (event) => {
  if (!state.composerChoiceOpen) return;
  if (event.target instanceof Element && event.target.closest("#composer-choice")) return;
  setComposerChoiceOpen(false, { focus: false });
});
$("context-trigger")?.addEventListener("click", () => setContextPopoverOpen(!state.contextPopoverOpen));
$("context-popover")?.addEventListener("click", (event) => {
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest("#context-compact")) {
    // Re-rendering the popover during compaction detaches the clicked button,
    // so stop the bubble here: the document-level outside-click handler would
    // otherwise see a detached target and close the popover mid-action.
    // 压缩时重绘弹层会让被点击的按钮脱离文档；在这里阻止冒泡，否则文档级“点击外部关闭”
    // 处理器会看到脱离的目标并在操作中途关掉弹层。
    event.stopPropagation();
    void compactActiveConversation();
  }
});
$("context-popover-close")?.addEventListener("click", () => closeContextPopover());
$("context-popover")?.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    closeContextPopover();
  }
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || !state.contextPopoverOpen || event.defaultPrevented) return;
  event.preventDefault();
  event.stopPropagation();
  closeContextPopover();
});
document.addEventListener("click", (event) => {
  if (!state.contextPopoverOpen) return;
  if (event.target instanceof Element && event.target.closest("#context-popover, #context-trigger")) return;
  closeContextPopover({ focus: false });
});
$("query").addEventListener("input", resizeComposer);
$("voice-input")?.addEventListener("click", () => {
  if (voiceInput.state === "idle") startVoiceInput();
  else stopVoiceInput();
});
if (typeof window !== "undefined") window.CloneNativeVoiceListener = handleVoiceEvent;
if ($("voice-input") && typeof window.CloneNative?.startVoiceInput !== "function") {
  $("voice-input").disabled = true;
  $("voice-input").title = t("voice-unsupported");
}
setVoiceButtonState("idle");
window.addEventListener("pagehide", () => {
  if (voiceInput.state !== "idle") cancelVoiceInput({ restore: false });
});
$("query").addEventListener("paste", async (event) => {
  // The decision to take over the paste must be synchronous: an await before
  // preventDefault lets WebKit insert the clipboard's text (the bare names of
  // Finder-copied files) before the attachments are built.
  // 是否接管这次粘贴必须同步决定：在 preventDefault 之前 await，会让 WebKit 先把剪贴板
  // 文本（Finder 复制文件的裸文件名）插进去，附件随后才构建。
  const clipboard = event.clipboardData;
  const allFiles = clipboardFileObjects(clipboard);
  const cachedPaths = cachedClipboardFilePaths();
  const plainText = clipboard?.getData("text/plain") ?? "";
  // A stale cache is worse than no cache: if the clipboard's text names none of
  // the cached files, the owner copied something else while the app stayed
  // active, so fall back to the browser's normal paste.
  // 过期缓存比没有缓存更糟：如果剪贴板文本不含任何缓存文件的名字，说明 App 保持激活时所有者
  // 复制了别的东西，退回浏览器正常的粘贴。
  const pathsMatchClipboard = cachedPaths.length > 0
    && (plainText.trim().length === 0 || cachedPaths.some((path) => plainText.includes(basenameOfPath(path))));
  const pastedPaths = pathsMatchClipboard ? cachedPaths : [];
  // A Finder image keeps its real name (its path is known); a screenshot or a
  // nameless bitmap still gets the stable screenshot name.
  // Finder 图片保留真实名称（路径已知）；截图或无名位图仍使用稳定的截图名。
  const imageFiles = clipboardAttachmentFiles(clipboard, { preserve: new Set(pastedPaths.map(basenameOfPath)) });
  const documentFiles = allFiles.filter((file) => !/^image\//.test(file.type));
  if (imageFiles.length === 0 && pastedPaths.length === 0 && documentFiles.length === 0) {
    clearCachedClipboardFilePaths();
    return;
  }
  event.preventDefault();
  clearCachedClipboardFilePaths();
  // A screenshot or a Finder file WebKit exposed as a File is attached
  // directly. A Finder copy exposed only as file URLs gets its bytes from the
  // native reader, so the paste becomes a chip instead of path text. Only a
  // file that cannot become an attachment keeps its absolute path, which
  // read_file can open.
  // 截图或 WebKit 以 File 暴露的 Finder 文件直接作为附件。只以文件 URL 暴露的 Finder 复制
  // 由原生读取器提供字节，粘贴因此成为 chip 而不是路径文本。只有无法成为附件的文件保留
  // 绝对路径，供 read_file 打开。
  const filesToAttach = [...imageFiles, ...documentFiles];
  if (pastedPaths.length > 0) {
    const represented = new Set([...allFiles.map((file) => file.name), ...filesToAttach.map((file) => file.name)]);
    const missing = pastedPaths.filter((path) => !represented.has(basenameOfPath(path)));
    if (missing.length > 0) {
      for (const file of await nativeClipboardFiles()) {
        if (!filesToAttach.some((existing) => existing.name === file.name && existing.size === file.size)) filesToAttach.push(file);
      }
    }
  }
  const added = filesToAttach.length > 0 ? await addAttachmentFiles(filesToAttach) : 0;
  const facts = [];
  if (added > 0) facts.push(`${added} 个附件`);
  const fallbackPaths = pastedPaths.filter((path) => {
    const name = basenameOfPath(path);
    const candidate = filesToAttach.find((file) => file.name === name);
    if (candidate === undefined) return true;
    return !state.attachments.some((item) => item.name === candidate.name && item.size === candidate.size);
  });
  if (fallbackPaths.length > 0) {
    insertComposerText(fallbackPaths.join("\n"));
    facts.push(`${fallbackPaths.length} 个文件路径（无法作为附件读取）`);
  }
  if (facts.length > 0) announce(`已从剪贴板添加 ${facts.join("、")}。`);
  $("query").focus();
});
$("query").addEventListener("keydown", (event) => {
  if (event.metaKey || event.ctrlKey) void refreshClipboardFilePaths();
}, true);
window.addEventListener("focus", () => { void refreshClipboardFilePaths(); });
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  void refreshClipboardFilePaths();
  void refresh();
});
$("attach").addEventListener("click", () => $("attachments").click());
$("attachments").addEventListener("change", (event) => { const input = event.target; const files = Array.from(input.files || []); input.value = ""; void addAttachmentFiles(files); });
$("attachment-preview").addEventListener("click", (event) => { const remove = event.target.closest("[data-remove-attachment]"); if (!remove) return; const [item] = state.attachments.splice(Number(remove.dataset.removeAttachment), 1); if (item?.livePreview !== true) releaseAttachmentPreview(item); renderAttachments(); });
window.addEventListener("beforeunload", () => { for (const url of attachmentPreviewUrls) URL.revokeObjectURL(url); attachmentPreviewUrls.clear(); });
function dragCarriesFiles(event) {
  return Array.from(event.dataTransfer?.types ?? []).includes("Files");
}
let fileDragDepth = 0;
window.addEventListener("dragenter", (event) => {
  if (!dragCarriesFiles(event)) return;
  event.preventDefault();
  fileDragDepth += 1;
  document.body.classList.add("dragging-files");
});
window.addEventListener("dragover", (event) => {
  if (!dragCarriesFiles(event)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
});
window.addEventListener("dragleave", (event) => {
  if (!dragCarriesFiles(event)) return;
  fileDragDepth = Math.max(0, fileDragDepth - 1);
  if (fileDragDepth === 0) document.body.classList.remove("dragging-files");
});
function fileURLsFromTransfer(dataTransfer) {
  const raw = typeof dataTransfer?.getData === "function" ? dataTransfer.getData("text/uri-list") : "";
  const paths = [];
  for (const line of String(raw ?? "").split(/\r?\n/)) {
    const value = line.trim();
    if (!value.startsWith("file://")) continue;
    try {
      const path = decodeURIComponent(new URL(value).pathname);
      if (path.length > 0 && !paths.includes(path)) paths.push(path);
    } catch {
      // A malformed URI is ignored; it cannot address a file. 畸形 URI 直接忽略；它无法寻址文件。
    }
  }
  return paths;
}

window.addEventListener("drop", (event) => {
  if (!dragCarriesFiles(event)) return;
  event.preventDefault();
  fileDragDepth = 0;
  document.body.classList.remove("dragging-files");
  const dropped = Array.from(event.dataTransfer?.files ?? []);
  if (dropped.length > 0) {
    void addAttachmentFiles(dropped);
    return;
  }
  // Some platforms expose a file drop only as a URI list. Insert the paths so
  // the file is still addressable instead of dropping the gesture silently.
  // 某些平台只把文件拖放暴露为 URI 列表。插入路径，让文件仍然可寻址，而不是静默丢掉这次拖放。
  const paths = fileURLsFromTransfer(event.dataTransfer);
  if (paths.length > 0) {
    insertComposerText(paths.join("\n"));
    announce(`已拖入 ${paths.length} 个文件路径。`);
    $("query").focus();
  }
});
window.addEventListener("dragend", () => {
  fileDragDepth = 0;
  document.body.classList.remove("dragging-files");
});
// macOS may deliver candidate-confirming Enter just after compositionend.
// macOS 可能在 compositionend 之后才派发确认候选词的回车。
const IME_ENTER_GRACE_MS = 100;
let isComposing = false;
let lastCompositionEndAt = -Infinity;
$("query").addEventListener("compositionstart", () => { isComposing = true; });
$("query").addEventListener("compositionend", () => { isComposing = false; lastCompositionEndAt = Date.now(); });
$("query").addEventListener("keydown", (event) => {
  if (handleSlashKeydown(event)) return;
  if (handleMentionKeydown(event)) return;
  if (event.key !== "Enter") return;
  if (isComposing || Date.now() - lastCompositionEndAt < IME_ENTER_GRACE_MS || event.isComposing || event.keyCode === 229) {
    event.preventDefault();
    return;
  }
  if (!event.shiftKey) { event.preventDefault(); $("request-form").requestSubmit(); }
});
document.addEventListener("keydown", (event) => {
  if (event.defaultPrevented) return;
  // Arrow keys and Home/End move through the sidebar's session buttons without
  // stealing keys from the composer or any other focused surface.
  // 上下方向键与 Home/End 在侧栏会话按钮间移动，不抢输入框或其他聚焦区域的按键。
  const sessionList = $("session-list");
  if (sessionList?.contains(document.activeElement)) {
    const sessionButtons = [...sessionList.querySelectorAll(".session")];
    if (sessionButtons.length > 0 && ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const current = sessionButtons.indexOf(document.activeElement);
      const next = event.key === "Home"
        ? 0
        : event.key === "End"
          ? sessionButtons.length - 1
          : Math.min(sessionButtons.length - 1, Math.max(0, current + (event.key === "ArrowDown" ? 1 : -1)));
      sessionButtons[next]?.focus();
      return;
    }
  }
  if (event.key === "Escape" && voiceInput.state !== "idle") {
    event.preventDefault();
    cancelVoiceInput({ restore: true, announceMessage: true });
    return;
  }
  const key = event.key.toLowerCase();
  if ((event.metaKey || event.ctrlKey) && key === "k") {
    event.preventDefault();
    openCommandPalette();
    return;
  }
  if ((event.metaKey || event.ctrlKey) && key === "n") {
    event.preventDefault();
    $("new-session").click();
    return;
  }
  if ((event.metaKey || event.ctrlKey) && key === ",") {
    event.preventDefault();
    openSettings();
    return;
  }
  if (event.key === "?" && !isEditableTarget(event.target)) {
    event.preventDefault();
    openCommandPalette();
    return;
  }
  if (event.key === "Escape") {
    if (state.commandPaletteOpen) {
      closeCommandPalette();
      return;
    }
    // The workbench modal is a modal dialog: Escape closes it before the drawer logic runs.
    // 工作台模态框是模态对话框：按 Escape 时先关闭它，再走到抽屉逻辑。
    if ($("workbench-modal")?.getAttribute("aria-hidden") === "false") {
      closeWorkbench();
      return;
    }
    const modalOpen = $("settings-modal")?.getAttribute("aria-hidden") === "false" || $("schedule-modal")?.getAttribute("aria-hidden") === "false";
    setSidebarOpen(false);
    closeSchedules();
    closeSettings();
    setConversationOutline(false);
    if (!modalOpen && state.workbenchOpen) setWorkbenchOpen(false);
  }
});
function updateScrollBottom() { const viewport = $("conversation"); const far = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop > 160; $("scroll-bottom").classList.toggle("visible", far); }
$("conversation").addEventListener("scroll", rememberCurrentScroll, { passive: true });
$("conversation").addEventListener("scroll", updateScrollBottom, { passive: true });
$("scroll-bottom").addEventListener("click", () => { const viewport = $("conversation"); viewport.scrollTo({ top: viewport.scrollHeight, behavior: "smooth" }); });
$("conversation-outline-toggle").addEventListener("click", () => { setConversationOutline(!state.outlineOpen); });
$("conversation-outline").addEventListener("click", (event) => { const row = event.target.closest("[data-outline-index]"); if (row) jumpToConversationTarget(Number(row.dataset.outlineIndex)); });
$("conversation-outline").addEventListener("keydown", (event) => {
  const rows = [...$("conversation-outline-list").querySelectorAll("[data-outline-index]")];
  if (rows.length === 0) return;
  if (event.key === "Home" || event.key === "End") { event.preventDefault(); rows[event.key === "Home" ? 0 : rows.length - 1].focus(); return; }
  const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
  if (step === 0) return;
  event.preventDefault();
  const current = rows.indexOf(document.activeElement);
  rows[Math.min(rows.length - 1, Math.max(0, current + step))].focus();
});
document.addEventListener("click", (event) => { if (!state.outlineOpen) return; if (event.target.closest("#conversation-outline, #conversation-outline-toggle")) return; setConversationOutline(false); });
$("conversation").addEventListener("scroll", () => { if (state.outlineOpen) scheduleConversationOutlineCurrent(); }, { passive: true });
$("sidebar-resizer").addEventListener("pointerdown", (event) => { sidebarResizeActive = true; document.body.classList.add("sidebar-resizing"); event.currentTarget.setPointerCapture(event.pointerId); applySidebarWidth(event.clientX); });
$("sidebar-resizer").addEventListener("pointermove", (event) => { if (sidebarResizeActive) applySidebarWidth(event.clientX); });
$("sidebar-resizer").addEventListener("pointerup", (event) => { sidebarResizeActive = false; document.body.classList.remove("sidebar-resizing"); event.currentTarget.releasePointerCapture(event.pointerId); });
$("sidebar-resizer").addEventListener("keydown", (event) => { if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return; event.preventDefault(); const current = Number($("sidebar-resizer").getAttribute("aria-valuenow")); applySidebarWidth(current + (event.key === "ArrowRight" ? 16 : -16)); });
window.addEventListener("resize", () => applySidebarWidth(Number($("sidebar-resizer").getAttribute("aria-valuenow")), false));
restoreSidebarWidth();
$("workbench-open").addEventListener("click", () => { closeSettings(); closeSchedules(); openWorkbench(); });
$("workbench-close").addEventListener("click", closeWorkbench);
$("workbench-starter-grid").addEventListener("click", (event) => {
  const attention = event.target.closest("[data-workbench-attention]");
  if (attention) {
    closeWorkbench();
    openSettings();
    selectSettingsSection(attention.dataset.workbenchSection || "agents");
    return;
  }
  const button = event.target.closest("[data-starter-id]");
  if (button) useStarter(button.dataset.starterId);
});
$("conversation-inner").addEventListener("click", (event) => {
  const button = event.target.closest("[data-starter-id]");
  if (button) useStarter(button.dataset.starterId);
});
$("workbench-modal").addEventListener("click", (event) => {
  if (event.target === $("workbench-modal")) closeWorkbench();
});
window.closeSchedules = closeSchedules;
window.closeSettings = closeSettings;
window.openSchedules = openSchedules;
window.openSettings = openSettings;
window.openWorkbench = openWorkbench;
window.closeWorkbench = closeWorkbench;
window.openMobileBinding = openMobileBinding;
window.selectSettingsSection = selectSettingsSection;
window.setSidebarOpen = setSidebarOpen;
window.cloneMarkdownForPreview = richText;
window.copyMarkdownCode = copyMarkdownCode;
window.setSimpleExperiencePreferences = (preferences = {}) => {
  for (const key of Object.keys(DEFAULT_SIMPLE_EXPERIENCE)) {
    if (typeof preferences[key] === "boolean") state.simpleExperience[key] = preferences[key];
  }
  applySimpleExperience();
  return { ...state.simpleExperience };
};
initTheme();
applySimpleExperience();
notifyDesktopNavigation("ready");
// The welcome starters and the workbench share one read. Loading it once at
// startup keeps the first screen useful without polling the Journal every three
// seconds; the workbench refresh button performs an explicit re-read.
// 欢迎页起点与工作台共用一次读取。启动时读一次，让首屏有用，又不必每三秒轮询 Journal；
// 工作台的刷新按钮执行显式重读。
window.setTimeout(() => { if (state.workbench === null && !state.workbenchLoading) void loadWorkbench(); }, 0);
if (location.protocol === "http:" || location.protocol === "https:") { void refresh({ preserveScroll: false }); state.refreshTimer = setInterval(() => { if (!document.hidden) { void refresh(); if (state.workbench === null && !state.workbenchLoading) void loadWorkbench(); } }, 3000); }

// Unattended autonomy switches. No budget ceilings: nothing turns autonomy off
// automatically or blocks worker model calls.
// 无人值守自治开关。不设任何预算上限：不会自动关闭自治，也不会拦截 Worker 模型调用。
(() => {
  const banner = $("autonomy-banner");
  if (!banner) return;

  const L = {
    "zh-CN": {
      off: "已关闭（默认安全）",
      on: "无人值守运行中",
      turnOn: "开启无人值守",
      turnOff: "立即关闭",
      enableOk: "确认开启",
      enableConfirm: "开启无人值守后：\n· 自动批准本地可逆代码修改（外部副作用与不可逆步骤仍由你确认）\n· 绝不自动重启，关闭后需你手动重新开启\n\n确认开启？",
      descOff: "开启后自动推进本地可逆任务；外部操作与不可逆步骤仍需你确认。",
      descOn: "正在自动批准本地可逆步骤并推进任务。外部操作与不可逆步骤仍需你确认。",
      details: "自治设置",
      hideDetails: "收起设置",
      saved: "自治设置已保存",
      unavailable: "当前守护进程未挂载自治接口",
    },
    en: {
      off: "Off (safe default)",
      on: "Unattended running",
      turnOn: "Enable unattended",
      turnOff: "Turn off now",
      enableOk: "Enable",
      enableConfirm: "Turning on unattended autonomy will:\n· Auto-approve local reversible edits, not external or irreversible steps; those still need you\n· Never re-enable itself; only you can turn it back on\n\nContinue?",
      descOff: "Turn on to advance local reversible tasks automatically. External and irreversible steps still need you.",
      descOn: "Auto-approving local reversible steps. External and irreversible steps still need you.",
      details: "Autonomy settings",
      hideDetails: "Hide settings",
      saved: "Autonomy settings saved",
      unavailable: "Autonomy API not mounted",
    },
  };

  const stateAuto = { supported: true, data: null, busy: false, detailsOpen: true, timer: null };

  function langPack() {
    const loc = state.strings && state.strings["new-session"] === "New request" ? "en" : "zh-CN";
    return L[loc];
  }

  function renderAutonomy(data) {
    if (!banner) return;
    if (!data || typeof data.enabled !== "boolean") { banner.hidden = true; return; }
    banner.hidden = false;
    stateAuto.data = data;
    const tAuto = langPack();
    const cfg = data.config || {};
    banner.classList.remove("is-on", "is-compact");
    if (data.enabled) banner.classList.add("is-on");
    const compact = !data.enabled;
    banner.classList.toggle("is-compact", compact);

    $("autonomy-state-pill").textContent = data.enabled ? tAuto.on : tAuto.off;
    $("autonomy-banner-desc").textContent = data.enabled ? tAuto.descOn : tAuto.descOff;

    const mainBtn = $("autonomy-main-toggle");
    mainBtn.textContent = data.enabled ? tAuto.turnOff : tAuto.turnOn;
    mainBtn.setAttribute("aria-pressed", data.enabled ? "true" : "false");
    mainBtn.disabled = stateAuto.busy;

    $("autonomy-details-toggle").textContent = stateAuto.detailsOpen ? tAuto.hideDetails : tAuto.details;
    $("autonomy-details-toggle").setAttribute("aria-expanded", stateAuto.detailsOpen ? "true" : "false");
    $("autonomy-details-toggle").hidden = compact;
    $("autonomy-details-panel").hidden = compact || !stateAuto.detailsOpen;

    $("autonomy-check-approve").checked = cfg.autoApproveReversible !== false;
    $("autonomy-check-review").checked = cfg.autoAcceptReview === true;
    $("autonomy-check-escalate").checked = cfg.adaptiveEscalation !== false;
  }

  async function refreshAutonomy() {
    if (!stateAuto.supported) return;
    if (document.hidden) return;
    try {
      const data = await api("/api/autonomy");
      window.__autonomyDebug = { ok: true, data: data.enabled, hasRender: typeof renderAutonomy };
      renderAutonomy(data);
    } catch (err) {
      window.__autonomyDebug = { err: String(err && err.message || err), status: err && err.status };
      if (err && err.status === 404) {
        stateAuto.supported = false;
        banner.hidden = true;
        if (stateAuto.timer) clearInterval(stateAuto.timer);
      }
    }
  }

  $("autonomy-details-toggle").addEventListener("click", () => {
    stateAuto.detailsOpen = !stateAuto.detailsOpen;
    if (stateAuto.data) renderAutonomy(stateAuto.data);
  });

  $("autonomy-main-toggle").addEventListener("click", async () => {
    if (stateAuto.busy || !stateAuto.data) return;
    const turningOn = !stateAuto.data.enabled;
    const tAuto = langPack();
    // The macOS WKWebView suppresses the browser-native dialog, so gate through the in-page modal.
    // macOS WKWebView 会抑制浏览器原生对话框，因此改用页内弹窗作为门禁。
    if (turningOn && !(await confirmDialog(tAuto.enableConfirm, tAuto.enableOk))) return;
    stateAuto.busy = true;
    renderAutonomy(stateAuto.data);
    try {
      const next = await api("/api/autonomy", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: turningOn }),
      });
      renderAutonomy(next);
      announce(turningOn ? tAuto.on : tAuto.off, false);
    } catch (err) {
      announce(err.message || String(err), true);
    } finally {
      stateAuto.busy = false;
      if (stateAuto.data) renderAutonomy(stateAuto.data);
    }
  });

  $("autonomy-save-budget").addEventListener("click", async () => {
    if (stateAuto.busy) return;
    const tAuto = langPack();
    stateAuto.busy = true;
    try {
      const next = await api("/api/autonomy", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          autoApproveReversible: $("autonomy-check-approve").checked,
          autoAcceptReview: $("autonomy-check-review").checked,
          adaptiveEscalation: $("autonomy-check-escalate").checked,
        }),
      });
      renderAutonomy(next);
      announce(tAuto.saved, false);
    } catch (err) {
      announce(err.message || String(err), true);
    } finally {
      stateAuto.busy = false;
    }
  });

  document.addEventListener("visibilitychange", () => { if (!document.hidden) void refreshAutonomy(); });
  stateAuto.timer = setInterval(refreshAutonomy, 3000);
  stateAuto.timer.unref?.();
  void refreshAutonomy();
})();
