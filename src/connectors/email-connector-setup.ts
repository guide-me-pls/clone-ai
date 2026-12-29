import {
  readActionConnectorSecrets,
  readActionConnectorSettings,
  writeActionConnectorSecret,
  writeActionConnectorSettings,
  type ActionConnectorSettings,
} from "./action-connector-registry.ts";

/**
 * Provider presets for the email connection wizard. The backend uses the same
 * host/port defaults when a request omits them; the UI uses the login and
 * authorization-code links to guide the owner.
 *
 * 邮箱连接向导的 Provider 预设。请求省略 host/port 时后端使用同一组默认值；
 * 界面使用登录与授权码链接引导所有者。
 */
export const EMAIL_PROVIDER_PRESETS = {
  gmail: {
    name: "Gmail / Google",
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    startTls: false,
    loginUrl: "https://accounts.google.com/",
    helpUrl: "https://myaccount.google.com/apppasswords",
    note: "Google 账号需要先开启两步验证，再生成应用专用密码；不要使用网页登录密码。",
  },
  outlook: {
    name: "Outlook / Microsoft",
    host: "smtp.office365.com",
    port: 587,
    secure: false,
    startTls: true,
    loginUrl: "https://outlook.live.com/mail/",
    helpUrl: "https://account.microsoft.com/security",
    note: "在 Microsoft 账户安全设置中启用 SMTP 认证或应用密码；部分账户需要管理员开启 SMTP AUTH。",
  },
  qq: {
    name: "QQ 邮箱",
    host: "smtp.qq.com",
    port: 465,
    secure: true,
    startTls: false,
    loginUrl: "https://mail.qq.com/",
    helpUrl: "https://service.mail.qq.com/",
    note: "QQ 邮箱 → 设置 → 账户 → POP3/IMAP/SMTP 服务，开启 SMTP 并生成授权码；密码处填授权码。",
  },
  "163": {
    name: "163 邮箱",
    host: "smtp.163.com",
    port: 465,
    secure: true,
    startTls: false,
    loginUrl: "https://mail.163.com/",
    helpUrl: "https://mail.163.com/",
    note: "163 邮箱 → 设置 → POP3/SMTP/IMAP，开启 SMTP 并生成授权码；密码处填授权码。",
  },
  icloud: {
    name: "iCloud 邮箱",
    host: "smtp.mail.me.com",
    port: 587,
    secure: false,
    startTls: true,
    loginUrl: "https://www.icloud.com/mail/",
    helpUrl: "https://appleid.apple.com/",
    note: "Apple ID 需要开启双重认证，并在 Apple ID 安全设置中生成 App 专用密码。",
  },
  custom: {
    name: "自定义 SMTP",
    host: "",
    port: 587,
    secure: false,
    startTls: true,
    loginUrl: "",
    helpUrl: "",
    note: "填写邮箱服务商提供的 SMTP 主机、端口和授权码；非本机服务器必须使用 TLS。",
  },
} as const;

export type EmailProviderId = keyof typeof EMAIL_PROVIDER_PRESETS;

export interface EmailConnectorSetupInput {
  provider?: string;
  email: string;
  password?: string;
  host?: string;
  port?: number;
  secure?: boolean;
  startTls?: boolean;
}

export interface EmailConnectorStatus {
  configured: boolean;
  provider?: string;
  email?: string;
  host?: string;
  port?: number;
  secure?: boolean;
  startTls?: boolean;
  hasPassword: boolean;
}

export const EMAIL_ACTION_PASSWORD_ENV = "CLONE_AI_SMTP_PASSWORD";
const EMAIL_ACTION_ID = "email-action";

/** Read the sanitized email connector status without ever returning the secret. 读取脱敏的邮箱连接状态，绝不返回密钥。 */
export async function readEmailConnectorStatus(dataDirectory: string): Promise<EmailConnectorStatus> {
  const actions = await readActionConnectorSettings(dataDirectory);
  const action = actions.find((entry) => entry.id === EMAIL_ACTION_ID)
    ?? actions.find((entry) => entry.kind === "smtp");
  if (action === undefined) return { configured: false, hasPassword: false };
  const secrets = await readActionConnectorSecrets(dataDirectory);
  const hasPassword = action.passwordEnv !== undefined && (secrets[action.passwordEnv]?.length ?? 0) > 0;
  return {
    configured: action.enabled && hasPassword,
    ...(action.provider === undefined ? {} : { provider: action.provider }),
    email: action.from,
    host: action.host,
    ...(action.port === undefined ? {} : { port: action.port }),
    ...(action.secure === undefined ? {} : { secure: action.secure }),
    ...(action.startTls === undefined ? {} : { startTls: action.startTls }),
    hasPassword,
  };
}

/** Save the email action connector and its 0600 local secret. 保存邮箱动作连接器及其 0600 本地密钥。 */
export async function saveEmailConnector(
  dataDirectory: string,
  input: EmailConnectorSetupInput,
): Promise<EmailConnectorStatus> {
  const email = typeof input.email === "string" ? input.email.trim() : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error("请输入有效的邮箱地址。");
  }
  const providerId = typeof input.provider === "string" && input.provider in EMAIL_PROVIDER_PRESETS
    ? input.provider as EmailProviderId
    : "custom";
  const preset = EMAIL_PROVIDER_PRESETS[providerId];
  const host = typeof input.host === "string" && input.host.trim().length > 0 ? input.host.trim() : preset.host;
  if (host.length === 0) throw new Error("自定义 SMTP 需要填写服务器地址。");
  const port = input.port ?? preset.port;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("SMTP 端口必须是 1-65535 的整数。");
  }
  const secure = input.secure ?? preset.secure;
  const startTls = input.startTls ?? preset.startTls;
  if (secure && startTls) throw new Error("SSL/TLS 与 STARTTLS 不能同时开启。");
  const secrets = await readActionConnectorSecrets(dataDirectory);
  const suppliedPassword = typeof input.password === "string" ? input.password!.trim() : "";
  if (suppliedPassword.length > 0) {
    await writeActionConnectorSecret(dataDirectory, EMAIL_ACTION_PASSWORD_ENV, suppliedPassword);
  } else if ((secrets[EMAIL_ACTION_PASSWORD_ENV]?.length ?? 0) === 0) {
    throw new Error("请填写邮箱授权码或应用专用密码。");
  }
  const settings: ActionConnectorSettings = {
    id: EMAIL_ACTION_ID,
    enabled: true,
    kind: "smtp",
    provider: providerId,
    host,
    port,
    from: email,
    to: email,
    user: email,
    passwordEnv: EMAIL_ACTION_PASSWORD_ENV,
    secure,
    startTls,
  };
  const existing = (await readActionConnectorSettings(dataDirectory)).filter((entry) => entry.id !== EMAIL_ACTION_ID);
  await writeActionConnectorSettings(dataDirectory, [settings, ...existing]);
  return readEmailConnectorStatus(dataDirectory);
}
