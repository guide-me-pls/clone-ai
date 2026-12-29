import { readJsonFile, writeJsonAtomic } from "../config/json-file.ts";
import { ConnectorActionRegistry } from "./action-connector.ts";
import { EmailActionConnector } from "./email-action-connector.ts";

/**
 * Owner-configured governed action connectors. Settings live beside the
 * read-only connector declarations in connectors.json under "actions"; only
 * environment variable names may appear there, never credential values.
 *
 * 所有者配置的受治理动作连接器。设置与只读 Connector 声明一起放在 connectors.json 的
 * "actions" 下；其中只能出现环境变量名，绝不能出现凭据值。
 */
export interface ActionConnectorSettings {
  id: string;
  enabled: boolean;
  kind: "smtp";
  /** Optional provider preset name for the settings UI. 设置界面使用的可选 Provider 预设名。 */
  provider?: string;
  host: string;
  port?: number;
  from: string;
  to?: string;
  user?: string;
  passwordEnv?: string;
  secure?: boolean;
  startTls?: boolean;
}

const CONFIG_FILE = "connectors.json";
const SECRETS_FILE = "connectors-secrets.json";

export async function readActionConnectorSettings(dataDirectory: string): Promise<ActionConnectorSettings[]> {
  const value = await readJsonFile<{ actions?: unknown[] }>(`${dataDirectory}/${CONFIG_FILE}`);
  const entries = Array.isArray(value?.actions) ? value.actions : [];
  return entries.map((entry, index) => validateActionConnectorSettings(entry, index));
}

export async function writeActionConnectorSettings(
  dataDirectory: string,
  actions: readonly unknown[],
): Promise<ActionConnectorSettings[]> {
  const validated = actions.map((entry, index) => validateActionConnectorSettings(entry, index));
  const existing = await readJsonFile<Record<string, unknown>>(`${dataDirectory}/${CONFIG_FILE}`) ?? {};
  await writeJsonAtomic(`${dataDirectory}/${CONFIG_FILE}`, { ...existing, actions: validated });
  return validated;
}

/** Read the 0600 local secret map; values never leave the daemon. 读取 0600 本地密钥表；值绝不离开 Daemon。 */
export async function readActionConnectorSecrets(dataDirectory: string): Promise<Record<string, string>> {
  const value = await readJsonFile<Record<string, unknown>>(`${dataDirectory}/${SECRETS_FILE}`);
  if (value === undefined || typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0),
  );
}

/** Store one named secret in the 0600 local secret map. 把一个具名密钥写入 0600 本地密钥表。 */
export async function writeActionConnectorSecret(dataDirectory: string, name: string, value: string): Promise<void> {
  if (!/^[A-Z_][A-Z0-9_]*$/i.test(name)) throw new Error("Secret name must be an environment variable name.");
  const existing = await readActionConnectorSecrets(dataDirectory);
  await writeJsonAtomic(`${dataDirectory}/${SECRETS_FILE}`, { ...existing, [name]: value });
}

export function validateActionConnectorSettings(value: unknown, index: number): ActionConnectorSettings {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Action connector declaration #${index} must be an object.`);
  }
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || record.id.trim().length === 0) {
    throw new Error(`Action connector declaration #${index} needs a non-empty id.`);
  }
  if (typeof record.enabled !== "boolean") {
    throw new Error(`Action connector "${record.id}" needs an explicit enabled flag.`);
  }
  if (record.kind !== "smtp") {
    throw new Error(`Action connector "${record.id}" kind must be "smtp".`);
  }
  if (record.provider !== undefined && (typeof record.provider !== "string" || record.provider.trim().length === 0)) {
    throw new Error(`Action connector "${record.id}" provider must be a non-empty string.`);
  }
  if (typeof record.host !== "string" || record.host.trim().length === 0) {
    throw new Error(`Action connector "${record.id}" needs a non-empty host.`);
  }
  if (typeof record.from !== "string" || record.from.trim().length === 0) {
    throw new Error(`Action connector "${record.id}" needs a non-empty from address.`);
  }
  if (record.port !== undefined && (!Number.isInteger(record.port) || (record.port as number) < 1 || (record.port as number) > 65_535)) {
    throw new Error(`Action connector "${record.id}" port must be an integer 1-65535.`);
  }
  if (record.to !== undefined && (typeof record.to !== "string" || record.to.trim().length === 0)) {
    throw new Error(`Action connector "${record.id}" to must be a non-empty string.`);
  }
  if (record.user !== undefined && (typeof record.user !== "string" || record.user.trim().length === 0)) {
    throw new Error(`Action connector "${record.id}" user must be a non-empty string.`);
  }
  if (record.passwordEnv !== undefined && (typeof record.passwordEnv !== "string" || !/^[A-Z_][A-Z0-9_]*$/i.test(record.passwordEnv))) {
    throw new Error(`Action connector "${record.id}" passwordEnv must be an environment variable name.`);
  }
  if ((record.user === undefined) !== (record.passwordEnv === undefined)) {
    throw new Error(`Action connector "${record.id}" needs both user and passwordEnv, or neither.`);
  }
  if (record.secure !== undefined && typeof record.secure !== "boolean") {
    throw new Error(`Action connector "${record.id}" secure must be a boolean.`);
  }
  if (record.startTls !== undefined && typeof record.startTls !== "boolean") {
    throw new Error(`Action connector "${record.id}" startTls must be a boolean.`);
  }
  return {
    id: record.id.trim(),
    enabled: record.enabled,
    kind: "smtp",
    ...(record.provider === undefined ? {} : { provider: (record.provider as string).trim() }),
    host: record.host.trim(),
    from: record.from.trim(),
    ...(record.port === undefined ? {} : { port: record.port as number }),
    ...(record.to === undefined ? {} : { to: (record.to as string).trim() }),
    ...(record.user === undefined ? {} : { user: (record.user as string).trim() }),
    ...(record.passwordEnv === undefined ? {} : { passwordEnv: record.passwordEnv as string }),
    ...(record.secure === undefined ? {} : { secure: record.secure as boolean }),
    ...(record.startTls === undefined ? {} : { startTls: record.startTls as boolean }),
  };
}

export function buildActionConnector(
  settings: ActionConnectorSettings,
  environment: NodeJS.ProcessEnv = process.env,
  secrets: Readonly<Record<string, string>> = {},
): EmailActionConnector | undefined {
  if (!settings.enabled || settings.kind !== "smtp") return undefined;
  const pass = settings.passwordEnv === undefined
    ? undefined
    : environment[settings.passwordEnv] ?? secrets[settings.passwordEnv];
  if (settings.user !== undefined && (pass === undefined || pass.length === 0)) return undefined;
  return new EmailActionConnector({
    id: settings.id,
    host: settings.host,
    from: settings.from,
    ...(settings.port === undefined ? {} : { port: settings.port }),
    ...(settings.to === undefined ? {} : { to: settings.to }),
    ...(settings.user === undefined ? {} : { user: settings.user }),
    ...(pass === undefined ? {} : { pass }),
    ...(settings.secure === undefined ? {} : { secure: settings.secure }),
    ...(settings.startTls === undefined ? {} : { startTls: settings.startTls }),
  });
}

export function buildActionConnectorRegistry(
  settings: readonly ActionConnectorSettings[],
  environment: NodeJS.ProcessEnv = process.env,
  secrets: Readonly<Record<string, string>> = {},
): ConnectorActionRegistry | undefined {
  const connectors = settings
    .map((entry) => buildActionConnector(entry, environment, secrets))
    .filter((connector): connector is EmailActionConnector => connector !== undefined);
  return connectors.length === 0 ? undefined : new ConnectorActionRegistry(connectors);
}
