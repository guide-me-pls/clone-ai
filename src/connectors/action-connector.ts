import { ENFORCED_DOMAINS, parseScope, type Scope } from "../authority/scope.ts";

/**
 * The governed action boundary. Read-only connectors stay in `connector.ts`;
 * an action connector is a separate capability with its own declared risk and
 * required scopes. It never grants authority by itself: the Kernel checks the
 * step's exact approval and scopes before calling it, and the Kernel mints the
 * receipt that proves the action ran.
 *
 * 受治理的动作边界。只读 Connector 留在 `connector.ts`；动作连接器是独立能力，
 * 必须自行声明风险与所需 Scope。它本身不授予权限：Kernel 先核对步骤的精确审批与
 * 已声明 Scope，再调用它，并由 Kernel 生成证明动作已执行的回执。
 */

export type ConnectorActionRisk = "external_side_effect" | "irreversible";

export interface ConnectorActionDefinition {
  /** Stable action name within the connector. Connector 内的稳定动作名。 */
  name: string;
  description: string;
  /** The action cannot be less risky than this. 动作风险不得低于此等级。 */
  risk: ConnectorActionRisk;
  /**
   * Scopes the step must already declare and cover. Unenforced domains are
   * refused at registration so a connector cannot claim a scope the policy
   * engine does not actually enforce.
   * 步骤必须已经声明并覆盖的 Scope。未实现强制的域在注册时即被拒绝，避免连接器
   * 声称一个策略引擎并未真正强制的范围。
   */
  requiredScopes: readonly Scope[];
}

export interface ConnectorActionContext {
  /** Stable per approved step/action/arguments, usable as an idempotency key. 按已批准步骤/动作/参数稳定生成，可作幂等键。 */
  operationId: string;
  signal: AbortSignal;
}

export interface ConnectorActionResult {
  ok: boolean;
  summary: string;
  /** Durable location the owner can inspect; required for a completed receipt. 所有者可复核的持久定位；成功回执必需。 */
  locator?: string;
  /** Bounded structured data for the worker; never authority. 给 Worker 的有界结构化数据，绝不是权限。 */
  data?: unknown;
  error?: string;
}

export interface ActionConnector {
  readonly id: string;
  readonly label: string;
  readonly scope: string;
  readonly actions: readonly ConnectorActionDefinition[];
  execute(
    action: string,
    input: Record<string, unknown>,
    context: ConnectorActionContext,
  ): Promise<ConnectorActionResult>;
}

export interface ConnectorActionDescriptor {
  connectorId: string;
  connectorLabel: string;
  connectorScope: string;
  action: string;
  description: string;
  risk: ConnectorActionRisk;
  requiredScopes: readonly Scope[];
}

export interface ConnectorActionExecutionRequest {
  connectorId: string;
  action: string;
  arguments: Record<string, unknown>;
  signal?: AbortSignal;
}

/**
 * The only action port a worker receives, and only after the Kernel has an
 * exact approval for the step. The worker cannot mint a receipt through it;
 * the Kernel records the receipt itself.
 * Worker 唯一能拿到的动作端口，且只在 Kernel 已取得该步骤精确审批后提供。Worker
 * 不能通过它自造回执；回执由 Kernel 自己记录。
 */
export interface ConnectorActionPort {
  readonly actions: readonly ConnectorActionDescriptor[];
  execute(request: ConnectorActionExecutionRequest): Promise<ConnectorActionResult>;
}

export interface ConnectorActionReceipt {
  operationId: string;
  connectorId: string;
  action: string;
  status: "completed";
  summary: string;
  locator: string;
  recordedAt: string;
}

export const MAX_CONNECTOR_ACTION_ARGUMENT_BYTES = 16_384;

/** Reject non-JSON or oversized action input before a connector sees it. 在连接器看到之前拒绝非 JSON 或超大的动作输入。 */
export function validateConnectorActionArguments(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Connector action arguments must be a JSON object.");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error("Connector action arguments must be a plain JSON object.");
  }
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new Error("Connector action arguments must be JSON-serializable.");
  }
  if (serialized === undefined) {
    throw new Error("Connector action arguments must be JSON-serializable.");
  }
  if (Buffer.byteLength(serialized, "utf8") > MAX_CONNECTOR_ACTION_ARGUMENT_BYTES) {
    throw new Error(`Connector action arguments exceed ${MAX_CONNECTOR_ACTION_ARGUMENT_BYTES} bytes.`);
  }
  return value as Record<string, unknown>;
}

/**
 * The owner-configured set of action connectors. Registration validates every
 * declaration up front so a malformed action fails closed before a step can
 * rely on it.
 * 所有者配置的动作连接器集合。注册时先校验全部声明，使畸形动作在步骤依赖它之前就安全失败。
 */
export class ConnectorActionRegistry {
  readonly #connectors = new Map<string, ActionConnector>();
  readonly #actions = new Map<string, { connector: ActionConnector; definition: ConnectorActionDefinition }>();

  constructor(connectors: readonly ActionConnector[]) {
    for (const connector of connectors) {
      if (typeof connector.id !== "string" || connector.id.trim().length === 0) {
        throw new Error("An action connector needs a non-empty id.");
      }
      if (this.#connectors.has(connector.id)) {
        throw new Error(`Duplicate action connector id: ${connector.id}`);
      }
      if (typeof connector.label !== "string" || connector.label.trim().length === 0) {
        throw new Error(`Action connector "${connector.id}" needs a non-empty label.`);
      }
      if (typeof connector.scope !== "string" || connector.scope.trim().length === 0) {
        throw new Error(`Action connector "${connector.id}" needs a non-empty scope.`);
      }
      if (typeof connector.execute !== "function") {
        throw new Error(`Action connector "${connector.id}" needs an execute function.`);
      }
      if (!Array.isArray(connector.actions) || connector.actions.length === 0) {
        throw new Error(`Action connector "${connector.id}" needs at least one action.`);
      }
      const actionNames = new Set<string>();
      for (const action of connector.actions) {
        const definition = normalizeAction(connector.id, action);
        if (actionNames.has(definition.name)) {
          throw new Error(`Action connector "${connector.id}" declares duplicate action "${definition.name}".`);
        }
        actionNames.add(definition.name);
        this.#actions.set(actionKey(connector.id, definition.name), { connector, definition });
      }
      this.#connectors.set(connector.id, connector);
    }
  }

  list(): readonly ConnectorActionDescriptor[] {
    return [...this.#actions.values()].map(({ connector, definition }) => ({
      connectorId: connector.id,
      connectorLabel: connector.label,
      connectorScope: connector.scope,
      action: definition.name,
      description: definition.description,
      risk: definition.risk,
      requiredScopes: [...definition.requiredScopes],
    }));
  }

  get(connectorId: string, action: string): { connector: ActionConnector; definition: ConnectorActionDefinition } | undefined {
    return this.#actions.get(actionKey(connectorId, action));
  }
}

function actionKey(connectorId: string, action: string): string {
  return `${connectorId}\u0000${action}`;
}

function normalizeAction(connectorId: string, action: ConnectorActionDefinition): ConnectorActionDefinition {
  if (typeof action !== "object" || action === null) {
    throw new Error(`Action connector "${connectorId}" has an invalid action declaration.`);
  }
  if (typeof action.name !== "string" || action.name.trim().length === 0) {
    throw new Error(`Action connector "${connectorId}" has an action without a name.`);
  }
  if (typeof action.description !== "string" || action.description.trim().length === 0) {
    throw new Error(`Action connector "${connectorId}" action "${action.name}" needs a description.`);
  }
  if (action.risk !== "external_side_effect" && action.risk !== "irreversible") {
    throw new Error(`Action connector "${connectorId}" action "${action.name}" risk must be external_side_effect or irreversible.`);
  }
  if (!Array.isArray(action.requiredScopes) || action.requiredScopes.length === 0) {
    throw new Error(`Action connector "${connectorId}" action "${action.name}" needs at least one required scope.`);
  }
  const requiredScopes = action.requiredScopes.map((scope, index) => {
    const parsed = parseScope(scope, `action "${connectorId}/${action.name}" requiredScopes[${index}]`);
    if (!ENFORCED_DOMAINS.includes(parsed.domain)) {
      throw new Error(
        `Action connector "${connectorId}" action "${action.name}" requires unenforced domain "${parsed.domain}"; declare an enforced scope such as network instead.`,
      );
    }
    return parsed;
  });
  return {
    name: action.name.trim(),
    description: action.description.trim(),
    risk: action.risk,
    requiredScopes,
  };
}
